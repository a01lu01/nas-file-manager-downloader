"""Only local fixtures and synthetic HTTP responses. No public network required."""

import asyncio
import hashlib
import json
import shutil
import socket
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import requests
import test_backend as base

from server.app import (
    budget,
    candidates,
    links,
    queue,
    scheduler,
    sites,
    storage,
)
from server.app.db import Store, settings
from server.app.models import Fault, digest
from server.app.worker import Job, execute

URL = "https://downloads.example.org/archive.zip?token=private-test"
DATA = b"synthetic payload"
SHA = hashlib.sha256(DATA).hexdigest()


def binary(data=DATA, status=200, etag='"file-1"', **headers):
    r = base.response(data, status)
    r.headers["ETag"] = etag
    r.headers.update(headers)
    return r


class Database(unittest.TestCase):
    def test_012_upgrade_twice_preserves_receipt_and_identity(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name).resolve()
            store = Store(root / "config", root / "downloads")
            store.root.mkdir()
            store.config.mkdir()
            store.cookies.mkdir()
            cred = "a" * 32
            (store.cookies / (cred + ".txt")).write_bytes(base.JAR)
            (store.cookies / (cred + ".txt")).chmod(0o600)
            entry = {"request_key": "old", "url": base.PROJECT}
            fingerprint = digest(
                dict(
                    entry,
                    account_id=None,
                    mode="all",
                    start=None,
                    end=None,
                    timezone="Asia/Shanghai",
                    media=None,
                    auth=None,
                    target_subdir=None,
                    output_format=None,
                )
            )
            snapshot = root / "old.db"
            with closing(sqlite3.connect(store.db)) as db:
                db.executescript((Path(__file__).parent / "fixtures/0.1.2.sql").read_text())
                db.execute(
                    "INSERT INTO settings(id,config) VALUES(1,?)",
                    (json.dumps({"channels": {"gallery": {"enabled": True}}}),),
                )
                db.execute("INSERT INTO batches VALUES('b',0,'original')")
                db.execute(
                    "INSERT INTO tasks(id,batch_id,request_key,fingerprint,status,reason,kind,site,url,cursor,pages,retries,expected_items,media) VALUES('t','b','old',?,'paused','user','project','artstation',?,'legacy',9,2,3,'[]')",
                    (fingerprint, base.PROJECT),
                )
                db.execute("INSERT INTO task_items(task,item,state) VALUES('t','1','verified')")
                db.execute(
                    "INSERT INTO site_credentials(site,revision,scope,entries,updated) VALUES('x',?,'scope',3,1)",
                    (cred,),
                )
                db.execute(
                    "INSERT INTO account_sources(author,dir_name,checked) VALUES('9','example',123)"
                )
                db.execute(
                    "INSERT INTO saved_media VALUES('','9','7','galleries/x/example/1','hash',12)"
                )
                db.commit()
            shutil.copyfile(store.db, snapshot)
            for _ in range(2):
                with store.owner():
                    scheduler.startup(store)
                    with store.connection() as db:
                        self.assertEqual(
                            tuple(
                                db.execute(
                                    "SELECT channel,engine,reason,cursor,pages,retries,expected_items,scan_complete FROM tasks"
                                ).fetchone()
                            ),
                            ("gallery", "gallery-dl", "user", None, 0, 2, 3, 0),
                        )
                        self.assertFalse(settings(db).channels.files.enabled)
                        self.assertEqual(
                            db.execute("SELECT path FROM saved_media").fetchone()[0],
                            "galleries/x/example/1",
                        )
                        self.assertEqual(
                            tuple(
                                db.execute(
                                    "SELECT dir_name,checked FROM account_sources"
                                ).fetchone()
                            ),
                            ("example", 123),
                        )
                        self.assertEqual(
                            db.execute("SELECT revision FROM site_credentials").fetchone()[0], cred
                        )
                        self.assertEqual(
                            db.execute("SELECT receipt FROM batches").fetchone()[0], "original"
                        )
                    self.assertTrue(
                        queue.submit(store, [dict(entry, channel="gallery")])["results"][0][
                            "replayed"
                        ]
                    )
                    self.assertEqual((store.cookies / (cred + ".txt")).read_bytes(), base.JAR)
            with closing(sqlite3.connect(snapshot)) as old:
                self.assertEqual(old.execute("SELECT cursor FROM tasks").fetchone()[0], "legacy")
                self.assertNotIn("channel", [r[1] for r in old.execute("PRAGMA table_info(tasks)")])


class Fixture(unittest.TestCase):
    setUp = base.Backend.setUp
    login = base.Backend.login
    configure = base.Backend.configure
    add = base.Backend.add
    cookie = base.Backend.cookie
    info = base.Backend.info
    act = base.Backend.act
    run_job = base.Backend.run_job

    def enable(self, **options):
        self.configure(
            channels={"gallery": {"enabled": True}, "files": {"enabled": True, **options}}
        )

    def file(self, key="f", url=URL, **params):
        return self.add(key, url, channel="files", **params)

    def stream(self, *responses):
        with patch.object(requests.adapters.HTTPAdapter, "send", side_effect=responses) as mock:
            token = queue.claim(self.store, "files")
            self.assertTrue(token)
            execute(self.store, *token)
        return mock

    def clear_delay(self):
        with self.store.connection(True) as db:
            db.execute("DELETE FROM site_limits")
            db.execute("UPDATE tasks SET next_run=0")


class Channels(Fixture):
    def test_file_batch_and_private_replay(self):
        self.enable(default_target_subdir="默认")
        valid = [{"channel": "files", "request_key": str(k), "url": URL + str(k)} for k in range(6)]
        entries = valid + [
            dict(valid[0], request_key="dup"),
            dict(valid[0], request_key="dir", target_subdir="../escape"),
            dict(valid[0], request_key="protocol", url="ftp://example.org/a"),
            dict(valid[0], request_key="hash", expected_sha256="bad"),
        ]
        for route in ("resolve", "tasks", "tasks"):
            res = self.api.post("/api/" + route, json={"items": entries})
            self.assertNotIn("private-test", res.text)
            rows = res.json()["results"]
            self.assertEqual(
                [r["error"] for r in rows[6:]],
                ["duplicate", "invalid_directory", "unsupported_url", "invalid_sha256"],
            )
            self.assertEqual([r["row"] for r in rows], list(range(1, 11)))
        self.assertTrue(all(r["replayed"] for r in rows[:6]))
        self.assertEqual(self.api.get("/api/tasks").json()["total"], 0)
        self.assertEqual(
            self.api.get("/api/tasks?channel=all&engine=http-stream&limit=1").json()[
                "channel_status_counts"
            ]["files"]["pending"],
            6,
        )
        self.assertEqual(self.api.get("/api/system/status").json()["site_counts"], {})
        self.assertEqual(len(list(self.store.sources.iterdir())), 6)
        self.assertTrue(
            all(p.stat().st_mode & 0o777 == 0o600 for p in self.store.sources.iterdir())
        )
        self.assertEqual(
            self.api.post("/api/tasks", json={"items": [{"url": base.PROJECT}, valid[0]]}).json()[
                "error"
            ],
            "mixed_channels",
        )
        self.assertEqual(
            self.api.post("/api/tasks", json=dict(valid[0], auth="cookie")).json()["results"][0][
                "error"
            ],
            "invalid_entry",
        )
        tid = rows[0]["task_id"]
        self.assertNotIn("private-test", str(self.info(tid)))
        self.act(tid, "cancel")
        self.api.delete("/api/tasks/" + tid).raise_for_status()
        self.assertEqual(len(list(self.store.sources.iterdir())), 5)

    def test_pause_capacity_cooldown_and_attempt_isolation(self):
        self.enable()
        a = self.add()
        b, c, d = [self.file(str(i)) for i in range(3)]
        gallery = queue.claim(self.store)
        first = queue.claim(self.store, "files")
        second = queue.claim(self.store, "files")
        self.assertIsNone(queue.claim(self.store, "files"))
        self.assertEqual(
            self.api.get("/api/system/status").json()["channels"]["files"]["running"], 2
        )
        queue.failure(self.store, *first, Fault("rate_limited", wait=900))
        self.assertTrue(scheduler.active(self.store, *gallery))
        self.assertTrue(scheduler.active(self.store, *second))
        self.assertIsNone(queue.claim(self.store, "files"))
        self.act(d, "pause")
        for scope, paused in (("files", True), ("global", True), ("global", False)):
            self.api.post(
                "/api/system/pause", json={"scope": scope, "paused": paused}
            ).raise_for_status()
        self.assertEqual(
            [self.info(t)["reason"] for t in (a, b, c, d)], [None, "system", "system", "user"]
        )
        self.api.post("/api/system/pause", json={"scope": "files", "paused": False})
        self.assertEqual(self.info(b)["status"], "cooling_down")
        queue.failure(self.store, *second, Fault("network"))
        self.assertEqual(self.info(c)["status"], "pending")
        self.assertEqual(self.info(d)["reason"], "user")

    def test_settings_confirmation_and_legacy(self):
        self.enable(concurrency=3)
        self.configure(
            channels={
                "gallery": {"enabled": True},
                "files": {"enabled": False, "download_limit_bps": 0},
            }
        )
        cfg = self.api.get("/api/settings").json()
        self.assertEqual(cfg["channels"]["files"]["concurrency"], 3)
        a = self.add()
        b = self.file()
        for key in ("gallery", "files"):
            cfg["channels"][key]["enabled"] = False

        def confirm():
            snapshot = self.api.get("/api/settings/channel-impact").json()
            cfg["confirmations"] = {k: v["token"] for k, v in snapshot["channels"].items()}

        confirm()
        self.act(b, "pause")
        c = self.file("second")
        self.assertEqual(self.api.put("/api/settings", json=cfg).status_code, 409)
        self.assertEqual(self.info(a)["status"], "pending")
        confirm()
        self.api.put("/api/settings", json=cfg).raise_for_status()
        self.assertEqual(self.api.put("/api/settings", json=cfg).status_code, 409)
        self.assertEqual(
            [self.info(t)["reason"] for t in (a, b, c)],
            ["channel_disabled", "user", "channel_disabled"],
        )
        self.assertEqual(self.act(c, "resume").status_code, 409)

    def test_http_disabled_and_paths(self):
        self.enable(allow_http=True)
        t = self.file(url="http://cdn.example.org/readme")
        self.enable(allow_http=False)
        self.assertEqual(self.info(t)["reason"], "http_disabled")
        for url in (
            "http://cdn.example.org/?private",
            "https://[::ffff:127.0.0.1]/a",
            "https://example.org:80/x",
            "https://user@example.org/a",
            "https://169.254.169.254/a",
            "https://my.lan.local/a",
            "https://224.1.1.1/a",
        ):
            with self.assertRaises(Fault):
                links.check_url(url, True)
        for name in ("../a", "/a", "A:B", "con.txt", "LPT1", "x.", "a\nb", "a\\b"):
            with self.assertRaises(Fault):
                links.safe_name(name)
        self.assertEqual(
            links.choose_name(None, None, "https://example.org/token=private", "tid"), "tid.bin"
        )
        (self.store.root / "files").symlink_to(self.store.config)
        self.assertEqual(
            self.api.post("/api/resolve", json={"channel": "files", "url": URL}).json()["results"][
                0
            ]["error"],
            "unsafe_path",
        )


class Files(Fixture):
    def setUp(self):
        super().setUp()
        self.enable()

    def test_transfer_and_publish_recovery(self):
        tid = self.file(filename="资料.zip", expected_sha256=SHA.upper())
        first = binary(b"", 302, Location=URL.replace("downloads", "cdn"))
        first.headers["Set-Cookie"] = "never=pass"
        with patch.object(storage, "confirm", side_effect=RuntimeError):
            mock = self.stream(first, binary())
        self.assertEqual(len(mock.call_args_list), 2)
        for call in mock.call_args_list:
            self.assertNotIn("Cookie", call.args[0].headers)
            self.assertTrue(call.kwargs["verify"])
            self.assertEqual(call.kwargs["proxies"], {})
        self.assertEqual(self.info(tid)["paths"], [])
        scheduler.startup(self.store)
        self.act(tid, "retry")
        self.stream().assert_not_called()
        info = self.info(tid)
        self.assertEqual(
            (info["status"], info["paths"], info["verification"], info["sha256"]),
            ("completed", ["files/资料.zip"], "matched", SHA),
        )
        self.assertFalse(list(self.store.sources.iterdir()))
        other = self.file("b", filename="资料.zip")
        self.stream(binary())
        self.assertEqual(self.info(other)["paths"], ["files/资料 (2).zip"])
        self.assertEqual(self.info(other)["verification"], "calculated")
        self.assertNotIn("private-test", self.api.get(f"/api/tasks/{tid}/logs").text)
        self.assertNotIn(b"private-test", self.store.db.read_bytes())

    def partial(self, etag='"file-1"'):
        tid = self.file()
        r = binary(DATA[:5], etag=etag)
        r.headers["Content-Length"] = str(len(DATA))
        self.stream(r)
        self.assertEqual(self.info(tid)["written_bytes"], 5)
        self.clear_delay()
        return tid

    def test_resume_truncates_unconfirmed_tail_and_honors_range(self):
        tid = self.partial()
        path = self.store.root / f".staging/{tid}/file/transfer-0"
        with path.open("ab") as stream:
            stream.write(b"uncommitted")
        scheduler.startup(self.store)
        self.assertEqual(path.read_bytes(), DATA[:5])
        mock = self.stream(
            binary(DATA[5:], 206, **{"Content-Range": f"bytes 5-{len(DATA) - 1}/{len(DATA)}"})
        )
        headers = mock.call_args.args[0].headers
        self.assertEqual((headers["Range"], headers["If-Range"]), ("bytes=5-", '"file-1"'))
        self.assertEqual((self.store.root / "files/archive.zip").read_bytes(), DATA)
        self.assertEqual(self.info(tid)["received"], len(DATA))

    def test_bad_ranges_require_explicit_restart(self):
        for k, r in enumerate(
            (
                binary(),
                binary(status=416),
                binary(status=206, etag='W/"file-1"'),
                binary(status=206, **{"Content-Range": "bytes 4-16/17"}),
                binary(status=206, etag='"other"', **{"Content-Range": "bytes 5-16/17"}),
            )
        ):
            tid = self.file(str(k))
            self.stream(binary(DATA[:5], **{"Content-Length": "17"}))
            self.clear_delay()
            self.stream(r)
            self.assertEqual(self.info(tid)["reason"], "restart_required")
            self.assertEqual(self.info(tid)["written_bytes"], 5)
            self.assertFalse(self.info(tid)["paths"])
            self.assertEqual(self.act(tid, "resume").status_code, 409)
            body = {"confirm": True, "file_revision": 0, "url": "https://another.example.org/b"}
            endpoint = "/api/tasks/" + tid + "/restart-file"
            self.api.post(endpoint, json=body).raise_for_status()
            self.act(tid, "pause")
            self.assertEqual(self.api.post(endpoint, json=body).status_code, 409)
            self.assertEqual(self.info(tid)["written_bytes"], 0)

    def test_weak_etag_and_checksum(self):
        tid = self.partial('W/"weak"')
        self.assertEqual(self.info(tid)["reason"], "restart_required")
        bad = self.file("bad", expected_sha256="0" * 64)
        self.stream(binary())
        self.assertEqual(self.info(bad)["verification"], "mismatch")
        self.assertFalse(self.info(bad)["paths"])

    def test_rejections_and_unknown_lengths(self):
        for i, (response, code) in enumerate(
            (
                (binary(b"<HTML>Login"), "not_direct_file"),
                (binary(b"#EXTM3U"), "not_direct_file"),
                (binary(status=302, Location="https://127.0.0.1/a"), "blocked_destination"),
                (binary(status=302, Location="http://example.org"), "http_disabled"),
                (binary(status=403), "source_unavailable"),
                (binary(**{"Content-Encoding": "gzip"}), "unexpected_response"),
            )
        ):
            tid = self.file(str(i))
            self.stream(response)
            self.assertEqual(self.info(tid)["reason"], code)
            self.assertFalse(self.info(tid)["paths"])
        for i, headers in enumerate(({}, {"Transfer-Encoding": "chunked"})):
            tid = self.file("unknown" + str(i))
            response = binary(**headers)
            del response.headers["Content-Length"]
            self.stream(response)
            self.assertEqual(self.info(tid)["reason"], None if headers else "unframed_response")
        self.assertEqual(self.info(tid)["written_bytes"], len(DATA))


class Gallery(Fixture):
    def test_eight_rows_and_gated_registry(self):
        urls = [
            base.PROJECT,
            "https://x.com/A/status/55",
            "https://twitter.com/a/status/55/video/1?s=private",
            "https://www.behance.net/gallery/23/Example",
            "https://t.bilibili.com/34",
            "https://imgur.com/a/AcDeF",
            base.PROFILE,
            "https://www.bilibili.com/video/BV123",
        ]
        self.assertTrue(all(s.key not in sites.REGISTRY for s in candidates.CANDIDATES))
        registry = sites.registry(*sites.REGISTRY.values(), *candidates.CANDIDATES)
        with patch.object(sites, "REGISTRY", registry):
            batch = {"items": [{"url": url, "request_key": str(i)} for i, url in enumerate(urls)]}
            for method in ("resolve", "tasks", "tasks"):
                rows = self.api.post("/api/" + method, json=batch).json()["results"]
                self.assertEqual(
                    [r.get("status", r.get("error")) for r in rows],
                    [
                        "pending",
                        "pending",
                        "duplicate",
                        "pending",
                        "pending",
                        "pending",
                        "paused",
                        "unsupported_url",
                    ],
                )
                self.assertEqual(rows[2]["notice"], "whole_post")
            self.assertEqual(self.api.get("/api/tasks").json()["total"], 6)
            self.assertEqual(
                sites.identify("https://www.bilibili.com/opus/34")[2], sites.identify(urls[4])[2]
            )
            for bad in (
                "https://www.bilibili.com/34",
                "https://t.bilibili.com/opus/34",
                "https://imgur.com/gallery/AcDeF",
                "https://x.com/a/status/12/photo/0",
            ):
                with self.assertRaises(Fault):
                    sites.identify(bad)

    def test_offline_real_extractors_to_disk(self):
        registry = sites.registry(*sites.REGISTRY.values(), *candidates.CANDIDATES)

        def img(n):
            return {
                "imageSizes": {
                    "allAvailable": [
                        {"url": f"https://mir-s3-cdn-cf.behance.net/project_modules/source/{n}.png"}
                    ]
                }
            }

        project = {
            "id": 23,
            "name": "Test",
            "owners": [],
            "modules": [
                {"__typename": "ImageModule", **img(1)},
                {"__typename": "VideoModule"},
                {
                    "__typename": "MediaCollectionModule",
                    "components": [
                        {"imageSizes": {"orig": img(n)["imageSizes"]["allAvailable"][0]}}
                        for n in (2, 3)
                    ],
                },
            ],
        }
        article = {
            "detail": {
                "modules": [
                    {
                        "module_top": {
                            "display": {"album": {"pics": [{"url": "https://i1.hdslb.com/1.jpg"}]}}
                        }
                    },
                    {
                        "module_content": {
                            "paragraphs": [
                                {
                                    "pic": {
                                        "pics": [
                                            {
                                                "url": "https://i2.hdslb.com/2.jpg",
                                                "live_url": "excluded",
                                            }
                                        ]
                                    }
                                }
                            ]
                        }
                    },
                ]
            }
        }

        def fake(adapter, request, **kw):
            self.assertNotIn("Cookie", request.headers)
            if "api.imgur.com" in request.url:
                self.assertTrue(request.headers.get("Authorization", "").startswith("Client-ID "))
                ids = ["AbcDE", "AbCde", "video"] if "xyZ12" in request.url else ["AbcDE"]
                return base.response(
                    {
                        "id": "xyZ12" if len(ids) > 1 else ids[0],
                        "media": [
                            {"id": i, "ext": "png", "is_animated": i == "video"} for i in ids
                        ],
                    }
                )
            self.assertNotIn("Authorization", request.headers)
            if "www.behance.net" in request.url:
                return base.response(
                    (
                        '<script id="beconfig-store_state">'
                        + json.dumps({"project": {"project": project}})
                        + "</script>"
                    ).encode()
                )
            if "bilibili.com" in request.url:
                return base.response(
                    ("window.__INITIAL_STATE__=" + json.dumps(article) + ";").encode()
                )
            return base.response(base.png())

        with (
            patch.object(sites, "REGISTRY", registry),
            patch.object(requests.adapters.HTTPAdapter, "send", fake),
        ):
            for idx, (url, num, excluded) in enumerate(
                (
                    ("https://www.behance.net/gallery/23/Example", 3, "embedded"),
                    ("https://t.bilibili.com/34", 2, "live_video"),
                    ("https://imgur.com/AbcDE", 1, None),
                    ("https://imgur.com/a/xyZ12", 2, "animated"),
                )
            ):
                self.add(str(idx), url, output_format=("cbz", "zip", "folder", "folder")[idx])
                result = self.run_job()
                self.assertEqual(result["counts"], {"published": num})
                self.assertEqual(result["excluded"], {excluded: 1} if excluded else {})
                self.assertTrue((self.store.root / result["paths"][0]).exists())

    def test_inventory_24_60_resume_and_no_intermediate_publication(self):
        self.cookie()
        tid = self.add(url=base.PROFILE)
        items = [base.asset(i, 400 + i) for i in range(60)]
        fixture = self

        class Stop(base.Source):
            def open(self, item):
                if len(self.opened) == 24:
                    fixture.act(tid, "pause")
                    raise Fault("stopped")
                return super().open(item)

        first = Stop(*items)
        execute(self.store, *queue.claim(self.store), first)
        info = self.info(tid)
        self.assertTrue(info["scan_complete"])
        self.assertEqual(
            (info["counts"], info["expected_items"]), ({"pending": 36, "published": 24}, 60)
        )
        scheduler.startup(self.store)
        self.act(tid, "resume").raise_for_status()
        second = base.Source(*items)
        self.assertEqual(self.run_job(second)["counts"], {"published": 60})
        self.assertEqual(len(second.opened), 36)

    def test_page_checkpoint_before_network_and_duplicate_cursor(self):
        self.cookie()
        tid = self.add(url=base.PROFILE)
        job = Job(self.store, *queue.claim(self.store))
        fixture = self

        class Broken(base.Source):
            def __iter__(self):
                yield base.asset(1)
                job.page("cursor")
                snap = fixture.info(tid)
                fixture.assertEqual(
                    (
                        snap["pages"],
                        snap["discovered_items"],
                        snap["expected_items"],
                        snap["phase"],
                    ),
                    (1, 1, None, "scanning"),
                )
                yield base.asset(2)
                job.page("cursor")

        source = Broken()
        with self.assertRaisesRegex(Fault, "incomplete_scan"):
            job.run(source)
        self.assertEqual(source.opened, [])
        self.assertEqual(self.info(tid)["counts"], {"pending": 1})

    def test_placeholder_quota_and_html(self):
        for index, (body, code) in enumerate(
            (
                (b"<html>login", "unexpected_response"),
                (b"capacity", "quota_exceeded"),
                (base.png(), "missing_media"),
            )
        ):
            tid = self.add(str(index))
            site = sites.get("artstation")
            from dataclasses import replace

            r = binary(body)
            r.url = (
                "https://i.imgur.com/removed.png" if index == 2 else "https://i.imgur.com/AbCdE.png"
            )
            if index == 1:
                r.headers["X-Ratelimit-ClientRemaining"] = "0"
            with (
                patch.object(
                    sites,
                    "REGISTRY",
                    sites.registry(replace(site, validate_media=candidates.imgur_response)),
                ),
                patch.object(base.Source, "open", return_value=r),
            ):
                execute(self.store, *queue.claim(self.store), base.Source(base.asset(1)))
            info = self.info(tid)
            self.assertEqual(info["reason"], code)
            self.assertFalse(info["paths"])
            if index == 1:
                self.assertEqual(info["status"], "paused")


class Scheduling(Fixture):
    def test_bandwidth_windows_and_separate_reservations(self):
        self.configure(
            download_limit_bps=16_000_000,
            channels={
                "gallery": {"enabled": True, "download_limit_bps": 6_000_000},
                "files": {"enabled": True, "download_limit_bps": 12_000_000},
            },
        )
        self.add()
        self.file()
        self.file("g")
        tokens = [
            queue.claim(self.store),
            queue.claim(self.store, "files"),
            queue.claim(self.store, "files"),
        ]
        with closing(sqlite3.connect(self.store.db, isolation_level=None)) as db:
            broker = budget.Broker(self.store, db)
            with patch("shutil.disk_usage", return_value=shutil._ntuple_diskusage(100, 0, 100)):
                broker.reserve(tokens[0], 60)
                with self.assertRaisesRegex(Fault, "low_space"):
                    broker.reserve(tokens[1], 50)
                broker.reserve(tokens[0], 0)
                broker.reserve(tokens[1], 50)

            async def simulate():
                now = 0
                for phase in range(3):
                    if phase == 2:
                        self.configure(download_limit_bps=8_000_000)
                    totals = [0, 0, 0]
                    active = [1, 2] if phase == 1 else [0, 1, 2]
                    waiting = {}
                    for q in broker.queues.values():
                        q.clear()
                    for _ in range(3000):
                        for i in active:
                            if i not in waiting:
                                broker.reserved[tokens[i]] = 0
                                future = asyncio.get_running_loop().create_future()
                                waiting[i] = future
                                broker.queues["gallery" if not i else "files"].append(
                                    (tokens[i], 65536, future)
                                )
                        broker.allocate(now)
                        for i in list(waiting):
                            if waiting[i].done():
                                totals[i] += waiting.pop(i).result()
                        now += 0.01
                    mbps = [n * 8 / 30_000_000 for n in totals]
                    self.assertAlmostEqual(sum(mbps), (16, 12, 8)[phase], delta=0.3)
                    self.assertAlmostEqual(mbps[0], (6, 0, 4)[phase], delta=0.2)
                    self.assertAlmostEqual(mbps[1], mbps[2], delta=0.2)

            asyncio.run(simulate())

    def test_ipc_stale_attempt_denied(self):
        self.add()
        token = queue.claim(self.store)

        async def run():
            left, right = socket.socketpair()
            with closing(sqlite3.connect(self.store.db, isolation_level=None)) as db, right:
                broker = budget.Broker(self.store, db)
                pipe = asyncio.create_task(broker.serve(left, token, "gallery"))
                client = budget.Client()
                client.sock = right
                await asyncio.to_thread(client.reserve, 64)
                self.assertEqual(await asyncio.to_thread(client.grant, 64), 64)
                client.consumed(32)
                self.act(token[0], "pause")
                with self.assertRaisesRegex(Fault, "stopped"):
                    await asyncio.to_thread(client.grant, 32)
                await pipe
                self.assertFalse(broker.reserved)

        asyncio.run(asyncio.wait_for(run(), 5))

    def test_real_supervisor_starts_three_isolated_workers(self):
        self.enable()
        self.configure(download_limit_bps=8_000_000)
        ids = [self.add(), self.file(), self.file("third")]
        start = asyncio.create_subprocess_exec
        seen = []

        async def spawn(python, mod, entry, tid, attempt, **kwargs):
            self.assertEqual((mod, entry), ("-m", "server.app.worker"))
            self.assertNotIn("private-test", str(kwargs["env"]))
            seen.append(tid)
            return await start(
                python,
                "-c",
                "import runpy;runpy.run_path('tests/fixtures/worker_http.py')",
                tid,
                attempt,
                **kwargs,
            )

        async def scenario():
            stop = asyncio.Event()
            with (self.store.config / "instance.lock").open() as lock:
                task = asyncio.create_task(scheduler.supervise(self.store, lock, stop))
                try:
                    peak = 0
                    for _ in range(150):
                        await asyncio.sleep(0.05)
                        with self.store.connection() as db:
                            states = [
                                tuple(row) for row in db.execute("SELECT status,reason FROM tasks")
                            ]
                        peak = max(peak, sum(status == "running" for status, _ in states))
                        if all(s not in ("pending", "running") for s, _ in states):
                            break
                    self.assertEqual(states, [("completed", None)] * 3)
                    self.assertEqual(peak, 3)
                    self.assertCountEqual(seen, ids)
                finally:
                    stop.set()
                    await task

        with patch("asyncio.create_subprocess_exec", spawn):
            asyncio.run(scenario())
        self.assertEqual(len(list((self.store.root / "files").iterdir())), 2)


class Acceptance(Fixture):
    def test_isolated_candidate_probe_does_not_activate_production(self):
        from server.app.trial import trial

        before = sites.REGISTRY
        parent = self.store.config.parent
        with patch.object(
            requests.adapters.HTTPAdapter,
            "send",
            side_effect=[
                base.response(
                    {"id": "AcDeF", "media": [{"id": "AcDeF", "ext": "jpg", "is_animated": False}]}
                ),
                base.response(base.png()),
            ],
        ):
            result = trial(parent, "https://imgur.com/AcDeF", "folder")
        self.assertIs(before, sites.REGISTRY)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["published"], 1)
        self.assertEqual(self.api.get("/api/tasks").json()["total"], 0)
        self.assertTrue((parent / result["sample"] / "downloads" / "galleries" / "imgur").is_dir())
        with self.assertRaises(Fault):
            trial(parent, "https://imgur.com/AcDeF?token=private", "folder")
        self.assertIs(before, sites.REGISTRY)

    def test_changed_order_is_never_published(self):
        tid = self.add()

        class Interrupted(base.Source):
            def open(self, item):
                if item.ordinal == 2:
                    raise Fault("access_denied")
                return super().open(item)

        execute(
            self.store,
            *queue.claim(self.store),
            Interrupted(base.asset(1), base.asset(2, ordinal=2)),
        )
        self.assertEqual(self.info(tid)["counts"], {"verified": 1, "failed": 1})
        self.act(tid, "retry")
        execute(
            self.store,
            *queue.claim(self.store),
            base.Source(base.asset(2), base.asset(1, ordinal=2)),
        )
        self.assertEqual(self.info(tid)["reason"], "source_changed")
        self.assertEqual(self.info(tid)["expected_items"], 2)
        self.assertFalse(self.info(tid)["paths"])

    def test_switch_keeps_source_private_and_purges_previous_bytes(self):
        self.enable()
        tid = self.file(expected_sha256=SHA, filename="fixed.bin")
        partial = binary(DATA[:4], **{"Content-Length": str(len(DATA))})
        with patch.object(requests.adapters.HTTPAdapter, "send", return_value=partial):
            execute(self.store, *queue.claim(self.store, "files"))
        self.act(tid, "pause")
        rid = next(self.store.sources.iterdir())
        result = self.api.post(
            "/api/tasks/" + tid + "/restart-file",
            json={
                "file_revision": 0,
                "confirm": True,
                "url": "https://changed.example.org/other?token=two",
            },
        )
        self.assertFalse(rid.exists())
        self.assertNotIn("token", result.text)
        with patch.object(requests.adapters.HTTPAdapter, "send", return_value=binary()) as send:
            execute(self.store, *queue.claim(self.store, "files"))
        self.assertNotIn("Range", send.call_args.args[0].headers)
        self.assertEqual((self.store.root / "files" / "fixed.bin").read_bytes(), DATA)
        self.assertEqual(self.info(tid)["verification"], "matched")
        self.assertEqual(self.info(tid)["received"], len(DATA) + 4)

    def test_clocked_pause_leaves_quota_and_manual_holds_alone(self):
        self.enable()
        quota = self.add()
        token = queue.claim(self.store)
        queue.failure(self.store, *token, Fault("quota_exceeded"))
        self.file()
        for paused in (True, False):
            self.api.post(
                "/api/system/pause", json={"scope": "global", "paused": paused}
            ).raise_for_status()
        self.assertIsNone(queue.claim(self.store))
        self.assertEqual(self.info(quota)["reason"], "quota_exceeded")
        self.assertEqual(self.info(quota)["retries"], 0)
        self.assertIsNotNone(queue.claim(self.store, "files"))

    def test_item_and_task_budgets_exhaust_without_multiplying(self):
        tid = self.add()
        source = base.Source(base.asset(1))
        with patch.object(source, "open", side_effect=Fault("network")) as fetch:
            for expected in ("cooling_down", "cooling_down", "cooling_down", "failed"):
                execute(self.store, *queue.claim(self.store), source)
                self.assertEqual(self.info(tid)["status"], expected)
                self.clear_delay()
        result = self.info(tid)
        self.assertEqual(fetch.call_count, 7)
        self.assertEqual(result["items"][0]["retries"], 3)
        self.assertEqual(result["retries"], 3)
        self.assertIsNone(queue.claim(self.store))

    def test_metadata_and_item_intervals_are_independent(self):
        self.configure(request_interval_ms=3000, item_interval_ms=1500)
        self.add()
        job = Job(self.store, *queue.claim(self.store))
        clock = [100.0]
        waits = []

        def advance(n):
            waits.append(n)
            clock[0] += n

        with (
            patch("server.app.worker.time.monotonic", side_effect=lambda: clock[0]),
            patch("server.app.worker.time.sleep", side_effect=advance),
        ):
            job.before_request()
            job.before_request(media=True)
            self.assertEqual(waits, [])
            job.before_request()
            job.run(base.Source(base.asset(1), base.asset(2, ordinal=2)))
        self.assertEqual(waits, [3.0, 1.5])

    def test_abnormal_child_exit_does_not_reset_neighbors(self):
        self.enable()
        self.add()
        failed = self.file()
        self.file("next")
        gallery = queue.claim(self.store)
        broken = queue.claim(self.store, "files")
        sibling = queue.claim(self.store, "files")
        with patch.object(scheduler, "child", side_effect=OSError):
            asyncio.run(
                scheduler.supervised_child(self.store, None, asyncio.Event(), broken, "files", None)
            )
        self.assertEqual(self.info(failed)["reason"], "engine_interrupted")
        self.assertTrue(scheduler.active(self.store, *gallery))
        self.assertTrue(scheduler.active(self.store, *sibling))
        self.assertEqual(self.info(sibling[0])["retries"], 0)

    def test_partial_206_is_accounted_but_never_committed(self):
        self.enable()
        tid = self.file()
        r = binary(DATA[:5], **{"Content-Length": str(len(DATA))})
        with patch.object(requests.adapters.HTTPAdapter, "send", return_value=r):
            execute(self.store, *queue.claim(self.store, "files"))
        self.clear_delay()
        cut = binary(DATA[5:8], 206, **{"Content-Range": "bytes 5-16/17", "Content-Length": "12"})
        with patch.object(requests.adapters.HTTPAdapter, "send", return_value=cut):
            execute(self.store, *queue.claim(self.store, "files"))
        result = self.info(tid)
        self.assertEqual(
            (result["received"], result["written_bytes"], result["checkpoint_bytes"]), (8, 5, 5)
        )
        scheduler.startup(self.store)
        self.assertEqual(
            (self.store.root / f".staging/{tid}/file/transfer-0").read_bytes(), DATA[:5]
        )

    def test_account_restart_reloads_stable_post_and_checks_identity(self):
        self.cookie()
        tid = self.add(url=base.PROFILE)
        first = Job(self.store, *queue.claim(self.store))
        item = base.asset(5)
        with patch.object(first, "fetch", side_effect=Fault("network")), self.assertRaises(Fault):
            first.run(base.Source(item))
        scheduler.startup(self.store)
        bad = base.replace(item, author="999")
        execute(self.store, *queue.claim(self.store), base.Source(bad))
        self.assertEqual(self.info(tid)["reason"], "source_changed")
        self.assertFalse(self.info(tid)["paths"])
        self.act(tid, "resume").raise_for_status()
        fresh = base.replace(item, urls=("https://pbs.twimg.com/media/updated.jpg?signature=test",))
        source = base.Source(fresh)
        result = self.run_job(source)
        self.assertEqual(source.opened, [item.key])
        self.assertEqual(result["expected_items"], 1)
        self.assertEqual(result["counts"], {"published": 1})
        self.assertNotIn("signature", str(result))
