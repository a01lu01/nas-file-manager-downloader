"""Offline acceptance cases. Never send a request to a real site."""

import asyncio
import io
import json
import os
import tempfile
import time
import unittest
import zipfile
from contextlib import ExitStack
from dataclasses import replace
from datetime import UTC, datetime
from importlib.metadata import version
from pathlib import Path
from unittest.mock import patch

import requests
from fastapi.testclient import TestClient
from gallery_dl.extractor.twitter import TwitterMediaExtractor, TwitterTweetExtractor
from PIL import Image

from server.app import credentials, engine, queue, scheduler, sites, storage
from server.app.db import Store
from server.app.main import create_app
from server.app.models import Entry, Fault, bounds
from server.app.worker import Job, SpeedWindow, execute

PROJECT = "https://www.artstation.com/artwork/Abc"
PROFILE = "https://x.com/example/media"
JAR = b"# Netscape HTTP Cookie File\n#HttpOnly_.x.com\tTRUE\t/\tTRUE\t0\tauth_token\tsynthetic-only\n.x.com\tTRUE\t/\tTRUE\t0\tct0\tcsrf-example\n.x.com\tTRUE\t/\tTRUE\t0\ttwid\tu%3D8\n"


def png():
    output = io.BytesIO()
    Image.new("RGB", (4, 3), "purple").save(output, format="PNG")
    return output.getvalue()


def response(data, status=200):
    res = requests.Response()
    res.status_code = status
    if not isinstance(data, bytes):
        data = json.dumps(data).encode()
        res.headers["Content-Type"] = "application/json"
    res.raw = io.BytesIO(data)
    res.headers["Content-Length"] = str(len(data))
    res.url = "https://www.artstation.com/"
    return res


def asset(n, post=111, at=100, ordinal=1, kind="photo"):
    return engine.MediaFile(
        f"{post}_{n}", str(post), "77", at, kind, ordinal, ("https://pbs.twimg.com/media/file.jpg",)
    )


class Source:
    author = "77"
    title = "Example"
    completed = True

    def __init__(self, *items):
        self.items = items
        self.opened = []

    def __iter__(self):
        for item in self.items:
            if isinstance(item, Exception):
                raise item
            yield item

    def open(self, item):
        self.opened.append(item.key)
        return response(png())


class Backend(unittest.TestCase):
    def setUp(self):
        stack = self.stack = ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.store = Store(root / "config", root / "downloads")
        self.store.config.mkdir()
        self.store.root.mkdir()
        self.password = root / "password"
        self.password.write_text("test-fixture\n")
        stack.enter_context(
            patch.dict(
                os.environ,
                WEB_PASSWORD_FILE=str(self.password),
                COOKIE_SECURE="true",
                WEB_ORIGIN="",
            )
        )
        self.api = stack.enter_context(
            TestClient(
                create_app(self.store, False),
                base_url="https://testserver",
                headers={"X-NFM-Request": "1"},
            )
        )
        self.login()
        self.config = {
            "channels": {"gallery": {"enabled": True}},
            "request_interval_ms": 0,
            "item_interval_ms": 0,
            "min_free_bytes": 0,
        }
        self.configure()

    def login(self):
        res = self.api.post("/api/auth/login", json={"password": "test-fixture"})
        self.assertEqual(res.status_code, 200)
        self.assertIn("HttpOnly", res.headers["set-cookie"])
        self.assertIn("Secure", res.headers["set-cookie"])

    def configure(self, **extra):
        self.config.update(extra)
        self.assertEqual(self.api.put("/api/settings", json=self.config).status_code, 200)

    def add(self, key="a", url=PROJECT, **extra):
        data = self.api.post("/api/tasks", json={"request_key": key, "url": url, **extra}).json()[
            "results"
        ][0]
        self.assertIn("task_id", data)
        return data["task_id"]

    def run_job(self, source=None):
        token = queue.claim(self.store)
        self.assertIsNotNone(token)
        Job(self.store, *token).run(source)
        return self.info(token[0])

    def info(self, tid):
        return self.api.get("/api/tasks/" + tid).json()

    def act(self, tid, op):
        return self.api.post("/api/tasks/" + tid + "/" + op)

    def cookie(self):
        res = self.api.post("/api/cookies/import?site=x", files={"file": ("cookies.txt", JAR)})
        self.assertEqual(res.status_code, 200, res.text)

    def accounts(self):
        return self.api.get("/api/gallery/accounts").json()

    def test_registry_controls_status_admission_routes_and_cookie_scopes(self):
        fixture = replace(
            sites.get("artstation"),
            key="sample",
            label="Sample",
            input_hosts=("sample.example",),
            recognize=lambda path: (
                ("project", "https://sample.example/p", None) if path == "/p" else None
            ),
            examples=("https://sample.example/p",),
            default_visible=False,
            cookie_required=("project",),
            transport=sites.Transport(
                metadata=("sample.example",), cookies=("sample.example",), media=("cdn.example",)
            ),
        )
        self.enterContext(
            patch.object(sites, "REGISTRY", sites.registry(*sites.REGISTRY.values(), fixture))
        )
        info = self.api.get("/api/system/status").json()
        self.assertEqual(info["version"], self.api.app.version)
        self.assertEqual([s["key"] for s in info["sites"]], ["artstation", "x", "sample"])
        self.assertEqual(
            info["sites"][-1],
            {
                "key": "sample",
                "label": "Sample",
                "kinds": ["project", "album"],
                "media": ["photo"],
                "cookie_domains": ["sample.example"],
                "cookie_required": ["project"],
                "default_visible": False,
                "examples": ["https://sample.example/p"],
            },
        )
        preview = {"url": "https://sample.example/p?ignore=1"}
        rows = self.api.post(
            "/api/resolve",
            json={
                "items": [
                    preview,
                    {**preview, "auth": "public"},
                    {**preview, "media": ["video"]},
                ]
            },
        ).json()["results"]
        self.assertEqual(rows[0]["reason"], "credential_required")
        self.assertEqual([r["error"] for r in rows[1:]], ["cookie_required", "unsupported_media"])
        target = "/api/cookies/import?site=sample"
        raw = b".sample.example\tTRUE\t/\tTRUE\t0\tsession\tdemo"
        self.assertEqual(
            self.api.post(target, content=raw + b"\n" + JAR).json()["error"], "unrelated_domain"
        )
        self.assertEqual(self.api.get("/api/cookies").json(), [])
        self.api.post(target, content=raw).raise_for_status()
        self.api.post("/api/cookies/sample/check").raise_for_status()
        tid = self.add("fixture", preview["url"])
        task = self.api.get("/api/tasks?site=sample").json()["items"][0]
        self.assertEqual((task["id"], task["site"], task["status"]), (tid, "sample", "pending"))
        self.assertEqual(self.api.get("/api/cookies/sample/waiting").json()["ids"], [])
        self.assertEqual(self.api.get("/api/tasks?site=unknown").status_code, 422)
        self.assertEqual(self.api.post("/api/cookies/unknown/check").status_code, 422)
        self.assertEqual(
            self.api.post("/api/cookies/import?site=unknown", content=raw).status_code, 422
        )

    def test_public_only_site_cannot_receive_credentials(self):
        public = replace(
            sites.get("artstation"),
            transport=sites.Transport(
                metadata=("www.artstation.com",), media=("cdn.artstation.com",)
            ),
        )
        self.enterContext(patch.object(sites, "REGISTRY", sites.registry(public)))
        row = self.api.post("/api/resolve", json={"url": PROJECT, "auth": "cookie"}).json()[
            "results"
        ][0]
        self.assertEqual(row["error"], "cookie_unsupported")
        response = self.api.post("/api/cookies/import?site=artstation", content=JAR)
        self.assertEqual(response.json()["error"], "cookie_unsupported")
        self.assertEqual(self.api.get("/api/cookies").json(), [])

    def test_auth_csrf_throttle(self):
        self.assertEqual(
            self.api.post(
                "/api/auth/logout", headers={"Origin": "https://invalid.example"}
            ).status_code,
            403,
        )
        self.assertEqual(self.api.post("/api/auth/logout").status_code, 200)
        self.assertEqual(self.api.get("/api/tasks").status_code, 401)
        self.assertEqual(self.api.post("/api/cookies/import?site=x", content=JAR).status_code, 401)
        self.assertEqual(self.api.get("/api/health").json(), {"status": "ok"})
        self.api.headers.pop("x-nfm-request")
        self.assertEqual(self.api.post("/api/auth/login", json={}).status_code, 403)
        self.api.headers["x-nfm-request"] = "1"
        for _ in range(10):
            self.assertEqual(
                self.api.post("/api/auth/login", json={"password": "bad"}).status_code, 401
            )
        self.assertEqual(
            self.api.post("/api/auth/login", json={"password": "bad"}).status_code, 429
        )

    def test_empty_password_and_instance_lock(self):
        with self.assertRaises(BlockingIOError), self.store.owner():
            self.fail()
        self.password.write_text("\n")
        with self.assertRaisesRegex(Fault, "missing_password"), TestClient(create_app(self.store)):
            self.fail()

    def test_batch_replay_duplicates_and_mixed(self):
        self.cookie()
        items = [{"request_key": str(n), "url": PROJECT + str(n)} for n in range(4)]
        items.extend({"request_key": str(n), "url": f"https://x.com/acct{n}"} for n in range(4, 7))
        items.extend(
            [
                {"request_key": "7", "url": PROJECT, "auth": "cookie"},
                {"request_key": "8", "url": PROJECT + "0?secret=fake"},
                {"request_key": "9", "url": "http://127.0.0.1/a"},
            ]
        )
        self.assertEqual(
            len(self.api.post("/api/resolve", json={"items": items}).json()["results"]), 10
        )
        self.assertEqual(self.api.get("/api/tasks").json()["total"], 0)
        result = self.api.post("/api/tasks", json={"items": items}).json()
        self.assertEqual(
            [r.get("status", r.get("error")) for r in result["results"]],
            ["pending"] * 7 + ["paused", "duplicate", "unsupported_url"],
        )
        replay = self.api.post("/api/tasks", json={"items": items}).json()
        self.assertEqual(result["batch_id"], replay["batch_id"])
        self.assertEqual(self.api.get("/api/tasks").json()["total"], 8)
        self.assertEqual(
            self.api.post("/api/tasks", json={"request_key": "0", "url": PROJECT}).json()[
                "results"
            ][0]["error"],
            "key_conflict",
        )
        self.assertEqual(self.api.get("/api/tasks?site=x&keyword=acct&limit=1").json()["total"], 3)

    def test_batch_size(self):
        items = [{"url": PROJECT + str(i), "request_key": str(i)} for i in range(100)]
        self.assertEqual(
            len(self.api.post("/api/tasks", json={"items": items}).json()["results"]), 100
        )
        self.assertEqual(self.api.post("/api/tasks", json={"items": items + [{}]}).status_code, 400)

    def test_control_and_rate(self):
        one, two = self.add(), self.add("b")
        token = queue.claim(self.store)
        self.assertIsNone(queue.claim(self.store))
        job = Job(self.store, *token)
        for global_limit, channel_limit, expected in (
            (200, 100, 100),
            (100, 200, 100),
            (0, 10, 10),
            (10, 0, 10),
            (0, 0, 0),
        ):
            self.configure(
                download_limit_bps=global_limit,
                channels={"gallery": {"enabled": True, "download_limit_bps": channel_limit}},
            )
            job.progress(True)
            self.assertEqual(job.cfg.limit, expected)
            self.assertEqual(
                self.api.get("/api/system/status").json()["channels"]["gallery"][
                    "effective_limit_bps"
                ],
                expected,
            )
        self.act(two, "pause")
        for scope in ("gallery", "global"):
            self.api.post("/api/system/pause", json={"scope": scope, "paused": True})
        self.api.post("/api/system/pause", json={"scope": "global", "paused": False})
        self.assertEqual(self.info(one)["reason"], "system")
        self.api.post("/api/system/pause", json={"scope": "gallery", "paused": False})
        self.assertEqual(self.info(one)["status"], "pending")
        self.assertEqual(self.info(two)["reason"], "user")
        with self.assertRaisesRegex(Fault, "stopped"):
            job.phase("downloading")
        self.config.update(channels={})
        self.assertEqual(
            self.api.put("/api/settings?confirm_count=1", json=self.config).status_code, 200
        )
        queue.recover(self.store)
        self.assertEqual(self.info(one)["reason"], "channel_disabled")
        self.assertEqual(self.act(one, "resume").status_code, 409)
        self.assertEqual(
            self.api.post("/api/resolve", json={"url": PROJECT}).json()["results"][0]["error"],
            "channel_disabled",
        )
        self.assertEqual(
            self.api.put("/api/settings", json={"channels": {"bt": {"enabled": True}}}).status_code,
            422,
        )
        self.configure(channels={"gallery": {"enabled": True}})
        self.assertIsNone(queue.claim(self.store))
        self.assertEqual(self.act(one, "resume").status_code, 200)

    def test_disable_rechecks_system_pause_and_active_count_in_transaction(self):
        one, two = self.add(), self.add("b")
        self.api.post("/api/system/pause", json={"scope": "global", "paused": True})
        self.act(two, "pause")
        self.assertEqual(self.info(one)["reason"], "system")
        self.assertEqual(self.info(two)["reason"], "user")
        preview = self.api.get("/api/settings/gallery-impact").json()
        self.assertEqual(preview, {"count": 1})
        self.assertEqual(self.api.put("/api/settings", json={}).status_code, 409)
        three = self.add("c")
        self.assertEqual(self.api.put("/api/settings?confirm_count=1", json={}).status_code, 409)
        self.assertTrue(self.api.get("/api/settings").json()["channels"]["gallery"]["enabled"])
        self.assertEqual(self.info(three)["reason"], "system")
        self.assertTrue(self.api.put("/api/settings?confirm_count=2", json={}).is_success)
        self.assertEqual(self.info(one)["reason"], "channel_disabled")
        self.assertEqual(self.info(two)["reason"], "user")
        self.assertEqual(self.info(three)["reason"], "channel_disabled")

    def test_restore_all_waiting_in_chunks_preserves_manual_pauses(self):
        def batch(prefix, auth, count):
            items = [
                {"request_key": prefix + str(i), "url": PROJECT + prefix + str(i), "auth": auth}
                for i in range(count)
            ]
            rows = self.api.post("/api/tasks", json={"items": items}).json()["results"]
            return [r["task_id"] for r in rows]

        waiting = batch("a", "cookie", 100) + batch("b", "cookie", 1)
        manual = batch("c", "public", 100)
        self.api.post(
            "/api/tasks/batch", json={"action": "pause", "ids": manual, "confirm_count": 100}
        ).raise_for_status()
        self.add("x", PROFILE)
        raw = b".artstation.com\tTRUE\t/\tTRUE\t0\tsession\tdemo"
        self.api.post("/api/cookies/import?site=artstation", content=raw).raise_for_status()
        base = "/api/cookies/artstation"
        snapshot = self.api.get(base + "/waiting").json()
        self.assertEqual(snapshot["ids"], sorted(waiting))
        self.assertEqual(self.api.post(base + "/resume", json=snapshot).status_code, 422)
        for ids in ([manual[0]], [waiting[0], waiting[0]]):
            body = {"token": snapshot["token"], "ids": ids}
            self.assertEqual(self.api.post(base + "/resume", json=body).status_code, 409)
        first = {"token": snapshot["token"], "ids": waiting[:100]}
        reply = self.api.post(base + "/resume", json=first).json()
        self.assertEqual([r["status"] for r in reply["results"]], ["pending"] * 100)
        self.assertEqual(self.api.post(base + "/resume", json=first).status_code, 409)
        rest = {"ids": waiting[100:], "token": reply["token"]}
        self.api.post(base + "/resume", json=rest).raise_for_status()
        self.assertEqual(self.api.get(base + "/waiting").json()["ids"], [])
        self.assertEqual(self.api.get("/api/tasks?status=paused").json()["total"], 101)
        self.assertEqual(self.api.get("/api/tasks?status=pending&offset=100").json()["total"], 101)

    def test_restore_rejects_stale_credentials_and_same_count_task_swaps(self):
        a = self.add(url=PROFILE)
        self.cookie()
        url = "/api/cookies/x/"
        old = self.api.get(url + "waiting").json()
        self.api.post("/api/cookies/import?site=x&confirm_count=1", content=JAR).raise_for_status()
        self.assertEqual(self.api.post(url + "resume", json=old).status_code, 409)
        current = self.api.get(url + "waiting").json()
        self.act(a, "resume")
        self.act(a, "pause")
        with self.store.connection(True) as db:
            db.execute("UPDATE site_credentials SET invalid=1 WHERE site='x'")
        b = self.add("b", PROFILE)
        with self.store.connection(True) as db:
            db.execute("UPDATE site_credentials SET invalid=0 WHERE site='x'")
        self.assertEqual(self.api.post(url + "resume", json=current).status_code, 409)
        self.assertEqual(self.info(a)["reason"], "user")
        self.assertEqual(self.info(b)["reason"], "credential_required")

    def test_auto_uses_local_credential_and_public_never_reads_it(self):
        post = "https://x.com/name/status/100"
        self.assertEqual(self.info(self.add("before", post))["auth"], "public")
        self.cookie()
        with patch.object(credentials, "load", wraps=credentials.load) as load:
            rows = self.api.post(
                "/api/resolve",
                json={
                    "items": [
                        {"url": post},
                        {"url": PROFILE, "auth": "auto"},
                        {"url": PROJECT},
                    ]
                },
            ).json()["results"]
            self.assertEqual([row["auth"] for row in rows], ["cookie", "cookie", "public"])
            load.assert_called_once()
        with patch.object(credentials, "load", side_effect=AssertionError):
            public = self.add("explicit", post, auth="public")
        with self.store.connection() as db:
            row = db.execute("SELECT revision,scope FROM tasks WHERE id=?", (public,)).fetchone()
            self.assertEqual(tuple(row), (None, None))
        auto = self.add("auto", post)
        self.assertEqual(self.info(auto)["auth"], "cookie")
        self.assertEqual(self.api.get("/api/system/status").json()["site_counts"], {"x": 3})
        self.api.delete("/api/cookies/x?confirm_count=1").raise_for_status()
        self.assertEqual(self.info(auto)["reason"], "credential_required")
        self.assertEqual(self.info(public)["status"], "pending")
        self.assertEqual(self.info(self.add("after", post, auth="auto"))["auth"], "public")

    def test_auto_unusable_cookie_does_not_silently_authorize(self):
        def preview():
            rows = self.api.post(
                "/api/resolve",
                json={
                    "items": [
                        {"url": "https://x.com/name/status/100"},
                        {"url": PROFILE},
                        {"url": PROFILE, "auth": "public"},
                        {"url": "https://x.com/other", "auth": "cookie"},
                    ]
                },
            ).json()["results"]
            self.assertEqual(rows[0]["auth"], "public")
            self.assertEqual(rows[1]["reason"], "credential_required")
            self.assertEqual(rows[2]["error"], "cookie_required")
            self.assertEqual(rows[3]["reason"], "credential_required")

        self.api.post("/api/cookies/import?site=x", content=JAR.splitlines()[1]).raise_for_status()
        preview()  # missing a required token
        expiry = int(time.time()) + 60
        jar = JAR.replace(b"\t0\t", f"\t{expiry}\t".encode())
        self.api.post("/api/cookies/import?site=x&confirm_count=0", content=jar).raise_for_status()
        with patch("server.app.credentials.time.time", return_value=expiry + 1):
            preview()
        with self.store.connection(True) as db:
            db.execute("UPDATE site_credentials SET invalid=1")
        preview()

    def test_account_range_uses_original_scope_media_and_root(self):
        self.cookie()
        self.add(url=PROFILE, media=["photo"])
        self.run_job(Source(asset(1)))
        account = self.accounts()[0]
        preview = {"url": PROFILE, "media": ["photo"]}
        row = self.api.post("/api/resolve", json=preview).json()["results"][0]
        self.assertEqual(row["last_success_until"], account["last_success_until"])
        self.configure(default_target_subdir="Changed")
        row = self.api.post("/api/resolve", json=preview).json()["results"][0]
        self.assertNotIn("last_success_until", row)
        entry = {
            "account_id": account["id"],
            "mode": "range",
            "start": "2024-01-01",
            "end": "2024-01-02",
        }
        tid = self.add("range", None, **entry)
        self.assertEqual(self.info(tid)["target"], "")
        self.assertEqual(self.info(tid)["media"], ["photo"])
        second = {**entry, "request_key": "range2"}
        self.assertEqual(
            self.api.post("/api/tasks", json=second).json()["results"][0]["error"], "account_busy"
        )
        self.act(tid, "cancel")
        self.api.post(
            "/api/cookies/import?site=x&confirm_count=0", content=JAR.replace(b"u%3D8", b"u%3D9")
        ).raise_for_status()
        self.assertEqual(
            self.api.post("/api/tasks", json=second).json()["results"][0]["error"],
            "different_identity",
        )

    def test_cookies_permissions_rotation_and_redaction(self):
        tid = self.add(url=PROFILE)
        self.assertEqual(self.info(tid)["reason"], "credential_required")
        self.cookie()
        path = next(self.store.cookies.glob("*.txt"))
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.api.post("/api/cookies/x/check").json()["valid_entries"], 3)
        self.act(tid, "resume")
        token = queue.claim(self.store)
        self.assertEqual(
            self.api.post(
                "/api/cookies/import?site=x", content=JAR.replace(b".x.com", b".bad.site")
            ).status_code,
            400,
        )
        self.assertTrue(path.exists())
        self.assertEqual(self.api.post("/api/cookies/import?site=x", content=JAR).status_code, 409)
        self.assertEqual(
            self.api.post("/api/cookies/import?site=x&confirm_count=1", content=JAR).status_code,
            200,
        )
        self.assertFalse(path.exists())
        queue.failure(self.store, *token, Fault("network"))
        self.assertEqual(self.info(tid)["reason"], "credential_changed")
        self.assertNotIn("synthetic-only", self.api.get("/api/cookies").text)
        self.assertNotIn(b"synthetic-only", self.store.db.read_bytes())
        self.assertEqual(self.api.delete("/api/cookies/x?confirm_count=1").status_code, 200)
        self.assertEqual(self.act(tid, "resume").status_code, 409)

    def test_inline_fallback_cleans_partial_without_restarting_gallery(self):
        tid = self.add()
        first, second = asset(1), replace(asset(2, ordinal=2), urls=("first", "second", "third"))
        visits = []
        partial = storage.stage(self.store, tid, "gallery") / ".item.part"

        class Cut(io.BytesIO):
            def read1(self, amount):
                if self.tell():
                    raise requests.packages.urllib3.exceptions.ProtocolError("synthetic")
                return super().read1(3)

        class Broken(Source):
            def open(self, item):
                (url,) = item.urls
                visits.append(url)
                if partial.exists():
                    raise AssertionError("stale partial file")
                result = response(png())
                if url == "first":
                    result.raw = Cut(png())
                if url == "second":
                    result.headers["Content-Length"] = "5000"
                return result

        info = self.run_job(Broken(first, second))
        self.assertEqual(visits, [first.urls[0], "first", "second", "third"])
        self.assertEqual(info["counts"], {"published": 2})
        self.assertEqual([r["retries"] for r in info["items"]], [0, 2])
        self.assertEqual(info["retries"], 0)
        self.assertEqual(self.api.get("/api/system/status").json()["cooldowns"], {})
        self.assertEqual(info["received"], len(png()) * 3 + 3)
        self.assertEqual(
            (self.store.root / info["paths"][0] / "0002_111_2.png").read_bytes(), png()
        )

    def test_inline_failure_and_task_cooldown_have_independent_limits(self):
        tid = self.add()
        source = Source(asset(1))
        with patch.object(source, "open", side_effect=Fault("network")) as failed:
            execute(self.store, *queue.claim(self.store), source)
            info = self.info(tid)
            self.assertEqual(failed.call_count, 4)
            self.assertEqual((info["status"], info["items"][0]["retries"]), ("cooling_down", 3))
            self.assertEqual(info["retries"], 1)
            with self.store.connection(True) as db:
                db.execute("DELETE FROM site_limits")
                db.execute("UPDATE tasks SET next_run=0")
            execute(self.store, *queue.claim(self.store), source)
            self.assertEqual(failed.call_count, 5)
            self.assertEqual(self.info(tid)["items"][0]["retries"], 3)
            self.assertEqual(self.info(tid)["retries"], 2)
            self.assertEqual(self.info(tid)["status"], "cooling_down")
            self.assertFalse((self.store.root / ".staging" / tid / "gallery/.item.part").exists())

    def test_inline_disabled_blocked_or_deferred(self):
        for n, (code, wait) in enumerate(
            (
                ("access_denied", 0),
                ("credential_invalid", 0),
                ("tls_error", 0),
                ("blocked_destination", 0),
                ("rate_limited", 600),
                ("network", 700),
                ("network", 0),
            )
        ):
            with self.subTest(code=code, wait=wait):
                if code == "network" and not wait:
                    self.configure(max_auto_retries=0)
                tid = self.add(str(n))
                source = Source(replace(asset(1), urls=("a", "b")))
                with patch.object(source, "open", side_effect=Fault(code, wait=wait)) as failed:
                    execute(self.store, *queue.claim(self.store), source)
                failed.assert_called_once()
                self.assertEqual(self.info(tid)["reason"], code)
                if wait:
                    self.assertGreater(self.info(tid)["next_run"], time.time() + wait - 5)
                with self.store.connection(True) as db:
                    db.execute("DELETE FROM site_limits")

    def test_pause_during_stream_failure_fences_fallback(self):
        tid = self.add()
        source = Source(replace(asset(1), urls=("a", "b")))

        def stop(item):
            self.act(tid, "pause").raise_for_status()
            raise Fault("network")

        with patch.object(source, "open", side_effect=stop) as failed:
            execute(self.store, *queue.claim(self.store), source)
        failed.assert_called_once()
        self.assertEqual(self.info(tid)["reason"], "user")
        self.assertEqual(self.api.get("/api/system/status").json()["cooldowns"], {})
        self.assertEqual(self.info(tid)["items"][0]["retries"], 0)

    def test_slow_stream_switches_without_waiting_for_read_buffer(self):
        self.add()
        clock = [100.0]

        class Trickle(io.BytesIO):
            def read1(self, amount):
                clock[0] += 5
                return super().read1(1)

        source = Source(replace(asset(1), urls=("slow", "good")))
        slow = response(png())
        slow.raw = Trickle(png())
        with (
            patch.object(source, "open", side_effect=[slow, response(png())]) as send,
            patch("server.app.worker.time") as timer,
        ):
            timer.monotonic.side_effect = lambda: clock[0]
            timer.time.side_effect = time.time
            info = self.run_job(source)
        self.assertEqual(clock[0], 120.0)
        self.assertTrue(slow.raw.closed)
        self.assertEqual([c.args[0].urls for c in send.call_args_list], [("slow",), ("good",)])
        self.assertEqual(info["counts"], {"published": 1})

    def test_managed_refresh_hook_on_missing_asset(self):
        tid = self.add()
        original = "https://cdna.artstation.com/file.png"
        fresh = "https://cdnb.artstation.com/new.png?signature=synthetic"
        seen = []

        def refresh(extr, item):
            self.assertIsInstance(extr.session.adapters["https://"], engine.Adapter)
            self.assertEqual(item.key, "1")
            return (fresh,)

        def fake(adapter, request, **options):
            if "/projects/" in request.url:
                return response(
                    {
                        "title": "中文作品",
                        "user": {"username": "demo"},
                        "description": "title",
                        "created_at": "2023-03-05T12:01:00Z",
                        "assets": [
                            {
                                "id": n,
                                "has_image": True,
                                "has_embedded_player": False,
                                "image_url": original,
                            }
                            for n in (1, 2)
                        ],
                    }
                )
            if "/users/" in request.url:
                return response({"username": "demo"})
            self.assertEqual(self.info(tid)["expected_items"], 2)
            self.assertNotIn("Cookie", request.headers)
            seen.append(request.url.split("?")[0])
            return response(b"", 404) if len(seen) == 1 else response(png())

        site = replace(sites.get("artstation"), refresh_item=refresh)
        with (
            patch.object(sites, "REGISTRY", sites.registry(site)),
            patch.object(requests.adapters.HTTPAdapter, "send", fake),
        ):
            result = self.run_job()
        self.assertEqual(seen, [original, fresh.split("?")[0], original])
        self.assertEqual(result["paths"], ["galleries/artstation/中文作品"])
        self.assertEqual(result["counts"], {"published": 2})
        self.assertNotIn("signature", str(result))
        self.assertNotIn("signature", self.api.get(f"/api/tasks/{tid}/logs").text)

    def test_site_cooldown_retry_and_bulk(self):
        self.configure(max_auto_retries=1)
        one = self.add()
        self.add("b")
        other = self.add("c", "https://x.com/example/status/123")
        token = queue.claim(self.store)
        queue.failure(self.store, *token, Fault("rate_limited", wait=700))
        queue.recover(self.store)
        self.assertGreater(self.info(one)["next_run"], time.time() + 690)
        self.assertEqual(queue.claim(self.store)[0], other)
        self.act(other, "cancel")
        with self.store.connection(True) as db:
            db.execute("DELETE FROM site_limits")
            db.execute("UPDATE tasks SET next_run=0")
        queue.failure(self.store, *queue.claim(self.store), Fault("network"))
        self.assertEqual(self.info(one)["status"], "failed")
        res = self.api.post(
            "/api/tasks/batch",
            json={"ids": [one, "unknown"], "action": "retry", "confirm_count": 2},
        ).json()
        self.assertEqual(
            res["results"],
            [{"id": one, "status": "pending"}, {"id": "unknown", "error": "task_not_found"}],
        )

    def test_disk_and_symlinks(self):
        for d in ("../config", "/root", "C:\\test", "nested//bad", ".staging", "nested/../a"):
            res = self.api.post("/api/resolve", json={"url": PROJECT, "target_subdir": d})
            self.assertIn("error", res.json()["results"][0])
        (self.store.root / "galleries").symlink_to(self.store.config)
        self.assertEqual(
            self.api.post("/api/resolve", json={"url": PROJECT}).json()["results"][0]["error"],
            "unsafe_path",
        )
        (self.store.root / "galleries").unlink()
        tid = self.add()
        self.configure(min_free_bytes=2**59)
        self.assertIsNone(queue.claim(self.store))
        self.assertEqual(self.info(tid)["reason"], "low_space")

    def test_real_artstation_extractor(self):
        raw = b".artstation.com\tTRUE\t/\tTRUE\t0\tfixture\tlocal-only"
        self.api.post("/api/cookies/import?site=artstation", content=raw)
        self.add(auth="public")
        self.add("with-cookie")

        def fake(adapter, request, **options):
            if "/projects/" in request.url:
                return response(
                    {
                        "title": "One",
                        "user": {"username": "demo"},
                        "description": "ok",
                        "created_at": "2023-03-05T12:01:00Z",
                        "assets": [
                            {
                                "id": 1,
                                "has_image": True,
                                "has_embedded_player": False,
                                "image_url": "https://cdna.artstation.com/asset.png",
                            }
                        ],
                    }
                )
            if "/users/" in request.url:
                return response({"username": "demo"})
            self.assertNotIn("Cookie", request.headers)
            self.assertEqual(request.url.split("?")[0], "https://cdna.artstation.com/asset.png")
            return response(png())

        with patch.object(requests.adapters.HTTPAdapter, "send", fake):
            info = self.run_job()
            self.assertIsNone(self.api.get("/api/cookies").json()[0]["last_verified"])
            self.run_job()
        self.assertGreater(self.api.get("/api/cookies").json()[0]["last_verified"], 0)
        self.api.post("/api/cookies/import?site=artstation&confirm_count=0", content=raw)
        self.assertIsNone(self.api.get("/api/cookies").json()[0]["last_verified"])
        self.assertEqual(info["counts"], {"published": 1})
        self.assertTrue((self.store.root / "galleries/artstation/One/0001_1.png").exists())

    def test_real_twitter_extractor(self):
        self.cookie()
        self.add(url=PROFILE)

        def tweets(extr):
            extr._user_obj = {"rest_id": "77"}
            yield {
                "id_str": "123",
                "extended_entities": {
                    "media": [
                        {
                            "id_str": "987",
                            "type": "photo",
                            "original_info": {},
                            "media_url_https": "https://pbs.twimg.com/media/abc.jpg",
                        }
                    ]
                },
            }
            extr._update_cursor(None)

        def fake(adapter, request, **kw):
            self.assertEqual(request.url.split("?")[0], "https://pbs.twimg.com/media/abc")
            self.assertNotIn("Cookie", request.headers)
            return response(png())

        with (
            patch.object(TwitterMediaExtractor, "tweets", tweets),
            patch.object(
                TwitterMediaExtractor,
                "_transform_tweet",
                return_value={
                    "tweet_id": 123,
                    "author": {"id": 77},
                    "date": datetime(2022, 1, 1, tzinfo=UTC),
                },
            ),
            patch.object(requests.adapters.HTTPAdapter, "send", fake),
        ):
            info = self.run_job()
        self.assertEqual(info["items"][0]["item"], "123_987")
        self.assertEqual(info["paths"], ["galleries/x/example/20220101_123_01_987.png"])
        self.assertEqual(info["expected_items"], 1)

    def test_single_post_filtered_total_before_download_and_readable_name(self):
        tid = self.add(url="https://x.com/Example/status/123", media=["photo"], output_format="zip")
        post = {
            "id_str": "123",
            "extended_entities": {
                "media": [
                    {
                        "id_str": "111",
                        "type": "video",
                        "original_info": {},
                        "video_info": {"variants": [{"url": "https://video.twimg.com/clip.mp4"}]},
                    },
                    {
                        "id_str": "222",
                        "type": "photo",
                        "original_info": {},
                        "media_url_https": "https://pbs.twimg.com/media/image.jpg",
                    },
                ]
            },
        }

        def media(adapter, request, **options):
            self.assertIn("pbs.twimg.com", request.url)
            self.assertEqual(self.info(tid)["expected_items"], 1)
            self.assertEqual(self.api.get("/api/tasks").json()["items"][0]["expected_items"], 1)
            return response(png())

        with (
            patch.object(TwitterTweetExtractor, "tweets", return_value=iter([post])),
            patch.object(
                TwitterTweetExtractor,
                "_transform_tweet",
                return_value={
                    "tweet_id": 123,
                    "author": {"id": 77},
                    "date": datetime(2026, 1, 3, tzinfo=UTC),
                },
            ),
            patch.object(requests.adapters.HTTPAdapter, "send", media),
        ):
            info = self.run_job()
        self.assertEqual(info["paths"], ["galleries/x/example_20260103_123.zip"])
        self.assertEqual(info["counts"], {"published": 1})

    def test_flat_files_stable_directory_and_reassigned_handle(self):
        self.cookie()
        self.add(url=PROFILE, target_subdir="相册")
        parent = self.store.root / "galleries/相册/x/example"
        parent.mkdir(parents=True)
        original = parent / "19700101_111_01_1.png"
        original.write_bytes(b"existing")
        items = [asset(1), asset(2, ordinal=2), asset(3, 222, 86400)]
        result = self.run_job(Source(*items))
        names = ["19700101_111_01_1 (2).png", "19700101_111_02_2.png", "19700102_222_01_3.png"]
        self.assertEqual(result["paths"], [f"galleries/相册/x/example/{name}" for name in names])
        self.assertEqual([row["name"] for row in result["items"]], names)
        self.assertEqual(original.read_bytes(), b"existing")
        self.assertTrue(all(path.is_file() for path in parent.iterdir()))
        self.add("renamed", "https://x.com/newname", target_subdir="相册", media=["photo"])
        again = self.run_job(Source(*items, asset(4, 333)))
        self.assertEqual(again["counts"], {"published": 1, "skipped": 3})
        self.assertEqual(again["paths"], ["galleries/相册/x/example/19700101_333_01_4.png"])
        self.add("new-author", PROFILE, target_subdir="相册")
        other = Source(replace(asset(1), author="88"))
        other.author = "88"
        result = self.run_job(other)
        self.assertEqual(result["paths"], ["galleries/相册/x/example (88)/19700101_111_01_1.png"])
        self.assertEqual({a["dir_name"] for a in self.accounts()}, {"example", "example (88)"})

    def test_flat_publication_competing_writer_after_intent(self):
        self.cookie()
        tid = self.add(url=PROFILE)
        rename = storage.rename_exclusive
        loser = self.store.root / "galleries/x/example/19700101_111_01_1.png"

        def compete(source, path):
            if path == loser:
                path.write_bytes(b"competing writer")
            rename(source, path)

        with patch.object(storage, "rename_exclusive", compete):
            result = self.run_job(Source(asset(1)))
        self.assertEqual(loser.read_bytes(), b"competing writer")
        self.assertEqual(result["paths"], ["galleries/x/example/19700101_111_01_1 (2).png"])
        with self.store.connection() as db:
            rows = db.execute("SELECT path,state FROM publications WHERE task=?", (tid,))
            self.assertEqual([tuple(row) for row in rows], [(result["paths"][0], "done")])

    def test_flat_reconcile_before_and_after_rename_and_mid_post_failure(self):
        self.cookie()
        tid = self.add(url=PROFILE)
        items = asset(1), asset(2, ordinal=2)
        with (
            patch.object(storage, "rename_exclusive", side_effect=RuntimeError),
            self.assertRaises(RuntimeError),
        ):
            self.run_job(Source(*items))
        self.assertEqual(self.info(tid)["counts"], {"verified": 1, "pending": 1})
        scheduler.startup(self.store)
        source = Source(*items)
        with (
            patch.object(storage, "confirm", side_effect=RuntimeError),
            self.assertRaises(RuntimeError),
        ):
            self.run_job(source)
        self.assertEqual(source.opened, [])
        self.assertEqual(self.info(tid)["paths"], [])
        scheduler.startup(self.store)
        self.assertEqual(self.info(tid)["counts"], {"published": 1, "pending": 1})
        self.assertIsNone(self.accounts()[0]["last_success_until"])
        source = Source(*items)
        result = self.run_job(source)
        self.assertEqual(source.opened, ["111_2"])
        self.assertEqual(result["counts"], {"published": 2})
        self.assertEqual(len(result["paths"]), 2)
        with self.store.connection() as db:
            saved = [r[0] for r in db.execute("SELECT path FROM saved_media ORDER BY item")]
        self.assertEqual(saved, result["paths"])
        self.assertTrue(all((self.store.root / p).read_bytes() == png() for p in saved))

    def test_flat_reconcile_rejects_changed_destination(self):
        self.cookie()
        tid = self.add(url=PROFILE)
        with (
            patch.object(storage, "confirm", side_effect=RuntimeError),
            self.assertRaises(RuntimeError),
        ):
            self.run_job(Source(asset(1)))
        path = self.store.root / "galleries/x/example/19700101_111_01_1.png"
        path.write_bytes(b"x" * len(png()))
        scheduler.startup(self.store)
        self.assertEqual(self.info(tid)["reason"], "check_publication")
        self.assertIsNone(self.accounts()[0]["last_success_until"])
        self.assertEqual(self.info(tid)["paths"], [])

    def test_pre_upgrade_post_intent_and_saved_media_remain_usable(self):
        self.cookie()
        tid = self.add(url=PROFILE)
        job = Job(self.store, *queue.claim(self.store))
        with (
            patch.object(storage, "publish_media", side_effect=RuntimeError),
            self.assertRaises(RuntimeError),
        ):
            job.run(Source(asset(1)))
        # Reproduce the old rename-before-confirmation crash, without a new-format marker.
        folder = storage.stage(self.store, tid, "111")
        relative = "galleries/x/77/111"
        path = self.store.root / relative
        path.parent.mkdir(parents=True)
        storage.rename_exclusive(folder, path)
        with self.store.connection(True) as db:
            row = db.execute(
                "SELECT item,name,size,hash FROM task_items WHERE task=?", (tid,)
            ).fetchone()
            manifest = {
                "author": "77",
                "inode": path.stat().st_ino,
                "files": [dict(row)],
            }
            db.execute("UPDATE account_sources SET dir_name=NULL")
            db.execute(
                "UPDATE tasks SET scan_complete=0,expected_items=NULL WHERE id=?",
                (tid,),
            )
            db.execute(
                "INSERT INTO publications VALUES(?, '111', ?, ?, 'intent')",
                (tid, relative, json.dumps(manifest)),
            )
        scheduler.startup(self.store)
        again = Source(asset(1), asset(2, 222))
        result = self.run_job(again)
        self.assertEqual(again.opened, ["222_2"])
        self.assertEqual(result["paths"], [relative, "galleries/x/example/19700101_222_01_2.png"])
        self.assertEqual((path / "0001_111_1.png").read_bytes(), png())
        self.add("again", PROFILE)
        self.assertEqual(self.run_job(Source(*again.items))["counts"], {"skipped": 2})

    def test_pack_no_overwrite(self):
        for n, fmt in enumerate(("zip", "cbz", "folder", "folder")):
            tid = self.add(str(n), output_format=fmt)
            result = self.run_job(Source(asset(1), asset(2, ordinal=2)))
            path = self.store.root / result["paths"][0]
            if fmt != "folder":
                with zipfile.ZipFile(path) as archive:
                    self.assertIsNone(archive.testzip())
                    self.assertEqual(len(archive.namelist()), 2)
            self.assertEqual(self.api.delete("/api/tasks/" + tid).status_code, 200)
            self.assertTrue(path.exists())
        self.assertEqual(len(list(path.parent.iterdir())), 4)

    def test_restart_before_and_after_publish(self):
        tid = self.add()
        token = queue.claim(self.store)
        with self.assertRaises(Fault):
            Job(self.store, *token).run(Source(asset(1), Fault("network")))
        scheduler.startup(self.store)
        source = Source(asset(1), asset(2, ordinal=2))
        with (
            patch.object(storage, "confirm", side_effect=RuntimeError("power loss")),
            self.assertRaises(RuntimeError),
        ):
            self.run_job(source)
        self.assertEqual(source.opened, ["111_1", "111_2"])
        scheduler.startup(self.store)
        result = self.run_job(Source())
        self.assertEqual(result["status"], "completed")
        self.assertEqual(len(self.info(tid)["paths"]), 1)

    def test_full_incremental_range_reset(self):
        self.cookie()
        tid = self.add(url=PROFILE)
        self.run_job(Source(asset(1), asset(2, ordinal=2), asset(1)))
        self.api.delete("/api/tasks/" + tid)
        account = self.accounts()[0]
        aid = account["id"]
        since = account["last_success_until"]
        self.add("inc", None, account_id=aid, mode="incremental")
        token = queue.claim(self.store)
        until = self.info(token[0])["end"]
        execute(
            self.store,
            *token,
            Source(asset(4, 222, since), asset(5, 223, since), Fault("network")),
        )
        self.assertEqual(self.accounts()[0]["last_success_until"], since)
        self.act(token[0], "retry")
        with self.store.connection(True) as db:
            db.execute("DELETE FROM site_limits")
        src = Source(asset(4, 222, since), asset(5, 223, since), asset(9, 224, until), asset(1))
        self.run_job(src)
        self.assertEqual(src.opened, ["222_4", "223_5"])  # incomplete scans never publish
        self.assertEqual(self.info(token[0])["counts"], {"published": 2})
        self.assertEqual(self.accounts()[0]["last_success_until"], until)
        self.add("second", None, account_id=aid, mode="incremental")
        self.assertEqual(self.run_job(Source())["paths"], [])
        check = self.accounts()[0]["last_success_until"]
        self.add(
            "range",
            None,
            account_id=aid,
            mode="range",
            start="1970-01-01",
            end="1970-01-01",
            timezone="UTC",
        )
        result = self.run_job(Source(asset(1), asset(2, ordinal=2), asset(99, 233, 86400)))
        self.assertEqual(result["counts"], {"skipped": 2})
        self.assertEqual(self.accounts()[0]["last_success_until"], check)
        self.api.post(f"/api/gallery/accounts/{aid}/reset", json={"confirm": True})
        self.assertIsNone(self.accounts()[0]["last_success_until"])
        self.assertTrue((self.store.root / "galleries/x/example/19700101_111_01_1.png").is_file())

    def test_child_runs_offline_and_stops_invalid_credential(self):
        self.cookie()
        tid = self.add(url=PROFILE)
        token = queue.claim(self.store)
        # Simulate an unusable revision after admission. Execution must revalidate it.
        next(self.store.cookies.glob("*.txt")).write_bytes(JAR.splitlines(keepends=True)[1])
        with (self.store.config / "instance.lock").open() as lock:
            asyncio.run(
                asyncio.wait_for(scheduler.child(self.store, lock, asyncio.Event(), token), 10)
            )
        self.assertEqual(self.info(tid)["reason"], "credential_unavailable")

    def test_cursor_restart_and_expired_fallback(self):
        self.cookie()
        tid = self.add(url=PROFILE)
        first = Job(self.store, *queue.claim(self.store))

        class PageOne(Source):
            def __iter__(self):
                yield asset(1)
                first.page("opaque-page-two")
                raise Fault("network")

        with self.assertRaisesRegex(Fault, "network"):
            first.run(PageOne())
        self.assertEqual(self.info(tid)["pages"], 1)
        self.assertIsNone(self.accounts()[0]["last_success_until"])
        queue.recover(self.store)
        token = queue.claim(self.store)
        job = Job(self.store, *token)
        job.restore_page()
        self.assertEqual(job.cursor, "opaque-page-two")
        self.assertEqual(job.visited, {"111_1"})
        execute(self.store, *token, Source(Fault("unexpected_status")))
        self.assertEqual(self.info(tid)["reason"], "cursor_expired")
        self.assertIsNone(self.accounts()[0]["last_success_until"])
        self.act(tid, "retry")
        with self.store.connection(True) as db:
            db.execute("DELETE FROM site_limits")
        source = Source(asset(1), asset(2, 222))
        self.run_job(source)
        self.assertEqual(source.opened, ["111_1", "222_2"])

    def test_retry_damaged_stage_only(self):
        tid = self.add()
        with self.assertRaisesRegex(Fault, "network"):
            self.run_job(Source(asset(1), asset(2, ordinal=2), Fault("network")))
        (storage.stage(self.store, tid, "gallery") / "0001_111_1.png").write_bytes(b"bad")
        scheduler.startup(self.store)
        source = Source(asset(1), asset(2, ordinal=2), asset(3, ordinal=3))
        self.run_job(source)
        self.assertEqual(source.opened, ["111_1", "111_2", "111_3"])

    def test_resume_auth_and_access_identity(self):
        self.cookie()
        tid = self.add(url=PROFILE)
        self.run_job(Source(asset(1)))
        account = self.accounts()[0]
        self.api.post(
            "/api/cookies/import?site=x&confirm_count=0", content=JAR.replace(b"u%3D8", b"u%3D9")
        )
        result = self.api.post(
            "/api/resolve", json={"mode": "incremental", "account_id": account["id"]}
        ).json()
        self.assertEqual(result["results"][0]["error"], "different_identity")
        self.assertEqual(self.info(tid)["status"], "completed")

    def test_actual_rate_and_hot_reload(self):
        self.configure(download_limit_bps=800)
        self.add()
        job = Job(self.store, *queue.claim(self.store))
        clock = [1.0]

        def sleep(delay):
            clock[0] += delay
            if clock[0] >= 1.5:
                self.configure(download_limit_bps=1600)

        job.sample = 1.0
        with (
            patch("server.app.worker.time.monotonic", side_effect=lambda: clock[0]),
            patch("server.app.worker.time.sleep", sleep),
        ):
            job.pace(100, 1)
        self.assertAlmostEqual(clock[0], 1.75)

    def test_untrusted_redirect_never_reaches_transport(self):
        self.add()
        job = Job(self.store, *queue.claim(self.store))
        gallery = engine.Gallery(job, [])
        res = response(b"", 302)
        res.request = requests.Request("GET", "https://cdna.artstation.com/file.jpg").prepare()
        res.headers["Location"] = "https://127.0.0.1/private"
        item = engine.MediaFile(
            "1", "gallery", "", 0, "photo", 1, ("https://cdna.artstation.com/file.jpg",)
        )
        with patch.object(requests.adapters.HTTPAdapter, "send", return_value=res) as transport:
            with self.assertRaisesRegex(Fault, "blocked_destination"):
                gallery.open(item)
            self.assertEqual(transport.call_count, 1)
        gallery.media.close()

    def test_artstation_album_page_failure_and_success(self):
        tid = self.add(url="https://www.artstation.com/demo/albums/12")
        missing = True

        def fake(adapter, request, **options):
            if "quick.json" in request.url:
                return response({"albums_with_community_projects": [{"id": 12, "title": "Demo"}]})
            if "projects.json" in request.url:
                second = "page=2" in request.url
                if second and missing:
                    return response(b"", 503)
                return response(
                    {
                        "data": [{"hash_id": "Two" if second else "One"}],
                        "total_count": 2,
                    }
                )
            if "/projects/" in request.url:
                number = 2 if "Two.json" in request.url else 1
                return response(
                    {
                        "title": "Title",
                        "user": {"username": "demo"},
                        "description": "ok",
                        "created_at": "2023-03-05T12:01:00Z",
                        "assets": [
                            {
                                "id": number,
                                "has_image": True,
                                "has_embedded_player": False,
                                "image_url": "https://cdna.artstation.com/asset.png",
                            }
                        ],
                    }
                )
            return response(png())

        with patch.object(requests.adapters.HTTPAdapter, "send", fake):
            execute(self.store, *queue.claim(self.store))
            result = self.info(tid)
            self.assertEqual(result["status"], "cooling_down")
            self.assertEqual(result["counts"], {"pending": 1})
            self.assertIsNone(result["expected_items"])  # project count != media count
            self.assertFalse(result["paths"])
            self.act(tid, "retry")
            with self.store.connection(True) as db:
                db.execute("DELETE FROM site_limits")
            missing = False
            result = self.run_job()
            self.assertEqual(result["counts"], {"published": 2})
            self.assertEqual(result["pages"], 2)
            self.assertEqual(result["expected_items"], 2)

    def test_task_rows_statuses_and_global_badges(self):
        a = self.add(url=PROJECT + "?token=redact#private")
        b = self.add("b", "https://twitter.com/Name/status/12345?tracking=test")
        c = self.add("c", "https://artstation.com/demo/albums/123/")
        self.act(c, "cancel")
        self.act(b, "pause")
        single = self.api.get("/api/tasks?status=pending").json()
        self.assertEqual(single["total"], 1)
        self.assertEqual(single["items"][0]["url"], PROJECT)
        self.assertEqual(self.info(a)["url"], PROJECT)
        self.assertEqual(self.info(b)["url"], "https://x.com/name/status/12345")
        data = self.api.get("/api/tasks?status=running,pending,cooling_down,paused&limit=1").json()
        self.assertEqual((data["total"], len(data["items"])), (2, 1))
        counts = {
            "pending": 1,
            "running": 0,
            "paused": 1,
            "cooling_down": 0,
            "failed": 0,
            "cancelled": 1,
            "completed": 0,
        }
        self.assertEqual(data["status_counts"], counts)
        other = self.api.get("/api/tasks?site=x&status=paused,paused&offset=1").json()
        self.assertEqual(
            other.pop("channel_status_counts"),
            {"gallery": counts, "files": dict.fromkeys(counts, 0)},
        )
        self.assertEqual(other, {"total": 1, "items": [], "status_counts": counts})
        self.assertEqual(self.api.get("/api/tasks?status=pending,bad").status_code, 422)

    def test_default_directory_precedence_and_validation(self):
        self.assertEqual(self.api.get("/api/settings").json()["default_target_subdir"], "")
        self.configure(default_target_subdir="NAS/画廊")
        self.assertEqual(
            self.api.post("/api/resolve", json={"url": PROJECT}).json()["results"][0]["target"],
            "NAS/画廊",
        )
        self.cookie()
        tid = self.add(url=PROFILE)
        self.run_job(Source(asset(1)))
        self.assertEqual(self.info(tid)["target"], "NAS/画廊")
        self.configure(default_target_subdir="Later")
        aid = self.accounts()[0]["id"]
        again = self.add("again", None, mode="incremental", account_id=aid)
        self.assertEqual(self.info(again)["target"], "NAS/画廊")
        self.assertEqual(self.info(self.add("root", target_subdir=""))["target"], "")
        self.assertEqual(self.info(self.add("specific", target_subdir="Art"))["target"], "Art")
        self.assertEqual(self.info(self.add("new"))["target"], "Later")
        for invalid in ("../other", "/root", "a//b", ".private"):
            self.assertEqual(
                self.api.put("/api/settings", json={"default_target_subdir": invalid}).status_code,
                422,
            )
        (self.store.root / "galleries" / "alias").symlink_to(self.store.config)
        self.assertEqual(
            self.api.put("/api/settings", json={"default_target_subdir": "alias"}).status_code, 400
        )
        self.assertEqual(self.api.get("/api/settings").json()["default_target_subdir"], "Later")

    def test_credential_expiry_and_waiting_tasks(self):
        self.add(url=PROFILE)
        expiry = int(time.time()) + 600
        raw = (
            JAR
            + f".x.com\tTRUE\t/\tTRUE\t{expiry}\tfirst\tfake\n.x.com\tTRUE\t/\tTRUE\t{expiry + 5}\tsecond\tfake\n".encode()
        )
        self.assertTrue(self.api.post("/api/cookies/import?site=x", content=raw).is_success)
        other = self.add("other", "https://x.com/another")
        self.act(other, "pause")
        self.add("public", "https://x.com/another/status/1234", auth="public")
        self.add("queued", "https://x.com/third")
        self.api.post("/api/cookies/x/check")
        summary = self.api.get("/api/cookies").json()[0]
        self.assertEqual(summary["earliest_expiry"], expiry)
        self.assertIsNone(summary["last_verified"])
        self.assertEqual((summary["affected"], summary["waiting_auth"]), (3, 1))
        self.assertTrue(
            self.api.post("/api/cookies/import?site=x&confirm_count=3", content=JAR).is_success
        )
        summary = self.api.get("/api/cookies").json()[0]
        self.assertEqual((summary["affected"], summary["waiting_auth"]), (3, 2))
        self.assertIsNone(summary["earliest_expiry"])
        self.assertNotIn("revision", summary)

    def test_account_summary_distinguishes_media_and_task_states(self):
        self.cookie()
        self.add(url=PROFILE)
        self.run_job(Source(asset(1)))
        current = self.accounts()[0]
        self.assertEqual(current["latest_counts"], {"saved": 1, "existing": 0, "failed": 0})
        self.assertIsNone(current["unfinished_task_id"])
        aid = current["id"]
        second = self.add("again", None, account_id=aid)
        self.assertEqual(self.accounts()[0]["unfinished_task_id"], second)
        self.assertEqual(self.accounts()[0]["latest_counts"], current["latest_counts"])

        class Broken(Source):
            def open(self, item):
                if item.post == "333":
                    raise Fault("invalid_image")
                return super().open(item)

        execute(
            self.store, *queue.claim(self.store), Broken(asset(1), asset(2, 222), asset(3, 333))
        )
        failed = self.accounts()[0]
        self.assertEqual(failed["latest_counts"], {"saved": 1, "existing": 1, "failed": 1})
        self.assertEqual((failed["unfinished"], failed["unfinished_task_id"]), (1, second))
        third = self.add("third", None, account_id=aid)
        self.act(third, "pause")
        self.assertEqual(self.accounts()[0]["unfinished_task_id"], third)
        self.act(third, "cancel")
        self.assertEqual(self.accounts()[0]["unfinished_task_id"], second)
        self.assertEqual(
            self.api.post(f"/api/gallery/accounts/{aid}/reset", json={"confirm": True}).status_code,
            200,
        )
        self.assertEqual(self.accounts()[0]["unfinished"], 0)
        self.assertIsNone(self.accounts()[0]["unfinished_task_id"])


class WebContract(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.store = Store(self.root / "config", self.root / "downloads")
        self.store.root.mkdir()
        self.store.config.mkdir()
        password = self.root / "password"
        password.write_text("test")
        stack.enter_context(
            patch.dict(
                os.environ, WEB_PASSWORD_FILE=str(password), WEB_ORIGIN="", COOKIE_SECURE="true"
            )
        )
        self.dist = self.root / "dist"

    def client(self):
        return TestClient(
            create_app(self.store, False, web_dist=self.dist), base_url="https://testserver"
        )

    def test_backend_only_and_version_visibility(self):
        with self.client() as api:
            self.assertEqual(api.get("/").status_code, 404)
            self.assertEqual(api.get("/api/health").json(), {"status": "ok"})
            self.assertEqual(
                api.get("/api/auth/status").json(),
                {"authenticated": False, "version": api.app.version},
            )
            self.assertEqual(api.get("/api/system/status").status_code, 401)
            api.post(
                "/api/auth/login",
                headers={"X-NFM-Request": "1"},
                json={"password": "test"},
            )
            system = api.get("/api/system/status").json()
            self.assertEqual(system["version"], api.app.version)
            self.assertEqual(
                system["engine_versions"],
                {
                    "gallery-dl": version("gallery-dl"),
                    "http-stream": version("requests"),
                },
            )

    def test_spa_public_files_and_api_boundary(self):
        (self.dist / "assets").mkdir(parents=True)
        (self.dist / "index.html").write_text("<title>Fixture</title>")
        (self.dist / "assets/main.js").write_text("export default 1")
        (self.dist / ".env").write_text("must not serve")
        (self.dist / "assets/private.txt").symlink_to(self.root / "password")
        with self.client() as api:
            for path in ("/", "/tasks/active", "/settings/"):
                self.assertEqual(api.get(path).text, "<title>Fixture</title>")
                head = api.head(path)
                self.assertEqual((head.status_code, head.content), (200, b""))
            asset = api.get("/assets/main.js")
            self.assertIn("javascript", asset.headers["content-type"])
            self.assertEqual(asset.text, "export default 1")
            self.assertEqual(api.head("/assets/main.js").content, b"")
            self.assertEqual(
                api.get(
                    "/assets/main.js", headers={"If-None-Match": asset.headers["etag"]}
                ).status_code,
                304,
            )
            for path in (
                "/.env",
                "/assets/missing",
                "/missing.png",
                "/assets/private.txt",
                "/%2E%2E/password",
            ):
                self.assertEqual(api.get(path).status_code, 404, path)
            self.assertEqual(api.post("/settings").status_code, 405)
            self.assertEqual(
                api.post("/api/auth/login", json={"password": "test"}).status_code, 403
            )
            api.headers["X-NFM-Request"] = "1"
            self.assertEqual(
                api.post(
                    "/api/auth/login",
                    headers={"Origin": "https://other.invalid"},
                    json={"password": "test"},
                ).status_code,
                403,
            )
            for path in ("/api", "/api/tasks", "/api/unknown"):
                self.assertEqual(api.get(path).status_code, 401)
            self.assertEqual(
                api.post("/api/auth/login", json={"password": "test"}).status_code, 200
            )
            self.assertEqual(api.get("/api/tasks").status_code, 200)
            for path in ("/api", "/api/unknown"):
                r = api.get(path)
                self.assertEqual(r.status_code, 404)
                self.assertIn("application/json", r.headers["content-type"])

    def test_011_columns_added_once_without_replacing_old_rows(self):
        with self.store.owner(), self.store.connection(True) as db:
            db.execute("ALTER TABLE account_sources DROP COLUMN dir_name")
            db.execute("ALTER TABLE tasks DROP COLUMN expected_items")
            db.execute("INSERT INTO account_sources(author,handle) VALUES('88','example')")
            db.execute("INSERT INTO tasks(id,url) VALUES('old',?)", (PROJECT,))
        for _ in range(2):
            with self.store.owner(), self.store.connection() as db:
                self.assertEqual(
                    tuple(db.execute("SELECT url,expected_items FROM tasks").fetchone()),
                    (PROJECT, None),
                )
                self.assertEqual(
                    tuple(db.execute("SELECT handle,dir_name FROM account_sources").fetchone()),
                    ("example", None),
                )
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_previous_db_upgrades_in_place(self):
        self.store.cookies.mkdir(mode=0o700)
        revision = "f" * 32
        path = self.store.cookies / (revision + ".txt")
        path.write_bytes(JAR.replace(b"\t0\t", b"\t200\t"))
        path.chmod(0o600)
        with self.store.connection(True) as db:
            db.execute("""CREATE TABLE site_credentials(site TEXT PRIMARY KEY,revision TEXT NOT NULL,
                scope TEXT NOT NULL,entries INTEGER NOT NULL,updated REAL NOT NULL,invalid INTEGER DEFAULT 0)""")
            db.execute("INSERT INTO site_credentials VALUES('x',?,'old',3,100,0)", (revision,))
        for _ in range(2):
            with self.store.owner(), self.store.connection() as db:
                row = credentials.get(db, "x")
                self.assertEqual(row["revision"], revision)
                self.assertEqual(row["earliest_expiry"], 200)
                self.assertIsNone(row["last_verified"])
                self.assertTrue(path.is_file())


class Boundaries(unittest.TestCase):
    def test_slow_window_forgets_bursts_and_resets_on_low_cap(self):
        window = SpeedWindow()
        window.observe(1, 2**20, 0)
        for _ in range(19):
            window.observe(1, 512, 0)
        with self.assertRaisesRegex(Fault, "network"):
            window.observe(1, 512, 0)
        for _ in range(60):
            window.observe(1, 500, 4000)
        for _ in range(19):
            window.observe(1, 512, 0)
        with self.assertRaisesRegex(Fault, "network"):
            window.observe(1, 512, 0)

    def test_destinations_and_cookie_scopes(self):
        for ip in (
            "127.0.0.1",
            "192.168.0.1",
            "169.254.169.254",
            "::1",
            "::ffff:127.0.0.1",
            "224.0.0.1",
        ):
            with self.assertRaises(Fault):
                engine.public_sockets("socket.connect", (None, (ip, 443)))
        for url in (
            "https://x.com:444",
            "https://x.com@localhost/",
            "http://x.com",
            "https://x.com.bad.test/",
        ):
            with self.assertRaises(Fault):
                engine.check_url("x", url, False)
        u = engine.check_url("x", "https://api.x.com/i/api", False)
        self.assertFalse(engine.matches("x.com", "/", u))
        self.assertTrue(engine.matches(".x.com", "/i", u))
        self.assertFalse(engine.matches(".x.com", "/i/a", u))
        with self.assertRaises(Fault):
            credentials.parse("x", JAR.replace(b"\t0\t", b"\t1\t"))

    def test_media_and_error_types(self):
        with tempfile.TemporaryDirectory() as temp:
            p = Path(temp) / "media"
            p.write_bytes(b"<html>login</html>")
            for kind in ("photo", "video"):
                with self.assertRaises(Fault):
                    storage.check_media(p, kind)
            p.write_bytes(b"".join(b"\0\0\0\x09" + k + b"x" for k in (b"ftyp", b"moov", b"mdat")))
            self.assertEqual(storage.check_media(p, "video"), "mp4")
        for code, error in (
            (401, "credential_invalid"),
            (403, "access_denied"),
            (429, "rate_limited"),
            (503, "network"),
        ):
            with self.assertRaisesRegex(Fault, error):
                engine.status_error(response(b"", code), True)

    def test_range(self):
        self.assertEqual(
            bounds(Entry(mode="range", start="1970-01-01", end="1970-01-01")), (-28800, 57600)
        )
        for start, end in (("2024-02-03", "2024-02-01"), ("2024-01-02T08:00", "2024-01-02T08:00")):
            with self.assertRaises(Fault):
                bounds(Entry(mode="range", start=start, end=end))
