"""One attempt per child. DB attempt tokens fence stale writes and publication."""

import errno
import json
import logging
import os
import shutil
import sys
import time
from collections import deque
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path

import requests
from gallery_dl import config, exception

from . import credentials, engine, storage
from .db import Store, event, settings, task_row, transition
from .integrity import sha256_file
from .models import Fault, require
from .queue import failure


class SpeedWindow:
    """Bound memory to one sample per second of actual network reads."""

    SECONDS = 20
    MIN_RATE = 16 * 1024

    def __init__(self):
        self.elapsed = 0.0
        self.total = 0
        self.samples = deque([(0.0, 0)])

    def observe(self, duration, amount, limit):
        self.elapsed += duration
        self.total += amount
        if 0 < limit <= self.MIN_RATE * 8 * 2:
            # A low cap, including a live change, must not trigger a source switch.
            self.samples.clear()
            self.samples.append((self.elapsed, self.total))
            return
        if self.elapsed - self.samples[-1][0] >= 1:
            self.samples.append((self.elapsed, self.total))
        while len(self.samples) > 1 and self.samples[1][0] <= self.elapsed - self.SECONDS:
            self.samples.popleft()
        start, before = self.samples[0]
        elapsed = self.elapsed - start
        if elapsed >= self.SECONDS:
            require(self.total - before >= self.MIN_RATE * elapsed, "network")


class Job:
    def __init__(self, store, tid, attempt):
        self.store = store
        self.tid = tid
        self.attempt = attempt
        with self.tx() as db:
            self.task = dict(task_row(db, tid))
            self.cfg = settings(db)
        self.last_request = self.last_item = 0
        self.sample = time.monotonic()
        self.received = 0
        self.visited = set()
        self.author = None
        self.cursor = None
        self.page_no = 0
        self.dir_name = None

    @contextmanager
    def tx(self, write=True):
        with self.store.connection(write) as db:
            require(task_row(db, self.tid)["attempt"] == self.attempt, "stopped")
            yield db

    def phase(self, phase):
        with self.tx() as db:
            db.execute("UPDATE tasks SET phase=?,speed=0 WHERE id=?", (phase, self.tid))

    def expect_items(self, count):
        # Report file counts only. Timeline and album page totals are not file counts.
        if self.task["kind"] == "account" or count is None:
            return
        require(type(count) is int and 0 < count < 2**63, "incomplete_scan")
        if self.task["expected_items"] != count:
            with self.tx() as db:
                db.execute("UPDATE tasks SET expected_items=? WHERE id=?", (count, self.tid))
            self.task["expected_items"] = count

    def page(self, cursor):
        # Account files are already published before the extractor advances the cursor.
        self.page_no += 1
        with self.tx() as db:
            db.execute(
                "UPDATE tasks SET pages=?,cursor=? WHERE id=?", (self.page_no, cursor, self.tid)
            )
            event(db, self.tid, "page_scanned")

    def restore_page(self):
        t = self.task
        if t["kind"] != "account" or not t["cursor"] or not t["account_id"]:
            return
        with self.tx(False) as db:
            author = db.execute(
                "SELECT author FROM account_sources WHERE id=?", (t["account_id"],)
            ).fetchone()[0]
            saved = db.execute(
                """SELECT i.item,s.path,s.hash,s.size FROM task_items i LEFT JOIN saved_media s
                ON s.item=i.item AND s.author=? AND s.target=? WHERE i.task=? AND i.page<=?""",
                (author, t["target"], self.tid, t["pages"]),
            ).fetchall()
        if all(
            r["path"] and storage.intact(storage.safe(self.store, r["path"]), r["size"], r["hash"])
            for r in saved
        ):
            self.visited.update(r["item"] for r in saved)
            self.cursor = t["cursor"]
            self.page_no = t["pages"]
        else:
            with self.tx() as db:
                db.execute("UPDATE tasks SET cursor=NULL,pages=0 WHERE id=?", (self.tid,))

    def before_request(self):
        with self.tx(False) as db:
            self.cfg = settings(db)
        delay = self.last_request + self.cfg.request_interval_ms / 1000 - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        self.last_request = time.monotonic()

    def progress(self, final=False):
        now = time.monotonic()
        elapsed = now - self.sample
        if not final and elapsed < 0.25:
            return
        with self.tx() as db:
            self.cfg = settings(db)
            storage.check_disk(self.store, self.cfg, self.task["target"])
            db.execute(
                "UPDATE tasks SET received=received+?,speed=?,updated=? WHERE id=?",
                (
                    self.received,
                    0 if final else round(self.received / max(0.001, elapsed)),
                    time.time(),
                    self.tid,
                ),
            )
        self.received = 0
        self.sample = now

    def pace(self, amount, start):
        limit = self.cfg.limit
        bits = amount * 8 - (time.monotonic() - start) * limit
        while bits > 0 and limit:
            before = time.monotonic()
            time.sleep(min(0.25, bits / limit))
            # Charge elapsed time at the previous rate before reloading the cap.
            bits -= (time.monotonic() - before) * limit
            self.progress()
            limit = self.cfg.limit

    def bind(self, author):
        if self.author:
            require(self.author == author, "source_changed")
            return
        author = engine.numeric(author)
        t = self.task
        with self.tx() as db:
            params = (author, t["scope"], t["target"], t["media"])
            db.execute(
                """INSERT OR IGNORE INTO account_sources(author,scope,target,media,handle)
                       VALUES(?,?,?,?,?)""",
                (*params, t["handle"]),
            )
            source = db.execute(
                "SELECT * FROM account_sources WHERE author=? AND scope=? AND target=? AND media=?",
                params,
            ).fetchone()
            if t["account_id"]:
                require(t["account_id"] == source["id"], "different_identity")
                require(t["generation"] == source["generation"], "source_reset")
            else:
                require(
                    not db.execute(
                        """SELECT 1 FROM tasks WHERE id!=? AND account_id=?
                    AND status IN ('paused','cooling_down','running')""",
                        (self.tid, source["id"]),
                    ).fetchone(),
                    "account_busy",
                )
            db.execute(
                "UPDATE account_sources SET handle=? WHERE id=?", (t["handle"], source["id"])
            )
            db.execute(
                "UPDATE tasks SET account_id=?,generation=? WHERE id=?",
                (source["id"], source["generation"], self.tid),
            )
            t.update(account_id=source["id"], generation=source["generation"])
            self.dir_name = storage.bind_directory(db, t, author)
            self.author = author

    def transfer(self, response, temp):
        require(
            response.status_code == 200
            and response.headers.get("Content-Encoding", "identity") == "identity",
            "unexpected_response",
        )
        try:
            length = response.headers.get("Content-Length")
            size = int(length) if length is not None else None
        except ValueError:
            raise Fault("unexpected_response") from None
        require(size is None or size >= 0, "unexpected_response")
        storage.check_disk(self.store, self.cfg, self.task["target"], size or 0)
        self.sample = time.monotonic()
        window = SpeedWindow()
        # urllib3.read(n) can wait for all n bytes despite a trickling socket.
        read = getattr(response.raw, "read1", None) or response.raw.read
        with temp.open("wb") as file:
            while True:
                start = time.monotonic()
                rate = self.cfg.limit
                try:
                    chunk = read(max(1, min(65536, rate // 32)) if rate else 65536)
                except (ConnectionError, TimeoutError):
                    raise Fault("network") from None
                if not chunk:
                    break
                self.received += len(chunk)
                window.observe(time.monotonic() - start, len(chunk), rate)
                self.pace(len(chunk), start)
                if (
                    file.tell() // (4 * 1024 * 1024)
                    != (file.tell() + len(chunk)) // (4 * 1024 * 1024)
                    or not size
                    and not file.tell()
                ):
                    storage.check_disk(self.store, self.cfg, self.task["target"], len(chunk))
                file.write(chunk)
                self.progress()
            require(file.tell() and (size is None or size == file.tell()), "network")
            file.flush()
            os.fsync(file.fileno())

    def retry_item(self, item, error):
        # Inline attempts and scheduler retries share the persisted per-item budget.
        # Leave a delayed attempt for a transient outage.
        with self.tx() as db:
            self.cfg = settings(db)
            limit = self.cfg.max_auto_retries - int(error.code == "network")
            changed = db.execute(
                """UPDATE task_items SET retries=retries+1
                   WHERE task=? AND item=? AND retries<?""",
                (self.tid, item.key, limit),
            ).rowcount
            if changed:
                event(db, self.tid, error.code, item.key)
            return bool(changed)

    def download(self, gallery, item, temp):
        remaining = deque(dict.fromkeys(item.urls))
        require(remaining, "not_found")
        network = None
        max_inline_retries = 3
        for attempt in range(max_inline_retries + 1):
            try:
                # Own the choice across both connection and body failures. A single
                # candidate prevents multiplying the budget in Gallery.open().
                candidate = replace(item, urls=(remaining.popleft(),))
                with gallery.open(candidate) as response:
                    self.transfer(response, temp)
                self.progress(True)
                return
            except Exception as exc:
                temp.unlink(missing_ok=True)
                error = classify(exc)
                if not engine.recoverable(error):
                    raise
                self.progress(True)
                if error.code == "network":
                    network = error
                error = network or error
                if attempt == max_inline_retries or not self.retry_item(item, error):
                    raise error from None
                if not remaining:
                    refresh = getattr(gallery, "refresh_item", None)
                    fresh = refresh(item) if refresh else ()
                    remaining.extend(dict.fromkeys(fresh or item.urls))

    def fetch(self, gallery, item, part):
        folder = storage.stage(self.store, self.tid, part)
        temp = storage.safe(self.store, folder / ".item.part")
        delay = self.last_item + self.cfg.item_interval_ms / 1000 - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        self.phase("downloading")
        self.download(gallery, item, temp)
        self.last_item = time.monotonic()
        self.phase("verifying")
        suffix = storage.check_media(temp, item.kind)
        checksum = sha256_file(temp)
        name = f"{item.ordinal:04d}_{item.key}.{suffix}"
        path = storage.safe(self.store, folder / name)
        with self.tx() as db:
            os.replace(temp, path)
            db.execute(
                """UPDATE task_items SET name=?,size=?,hash=?,state='verified',error=NULL
                       WHERE task=? AND item=?""",
                (name, path.stat().st_size, checksum, self.tid, item.key),
            )
            event(db, self.tid, "verified", item.key)

    def process(self, gallery, item, part):
        if item.key in self.visited:
            return
        self.visited.add(item.key)
        t = self.task
        with self.tx() as db:
            db.execute(
                """INSERT OR IGNORE INTO task_items(task,item,part,ordinal,kind,published,page,state)
                VALUES(?,?,?,?,?,?,?,'pending')""",
                (
                    self.tid,
                    item.key,
                    part,
                    item.ordinal,
                    item.kind,
                    item.published,
                    self.page_no + 1,
                ),
            )
            previous = db.execute(
                "SELECT * FROM task_items WHERE task=? AND item=?", (self.tid, item.key)
            ).fetchone()
            require(
                previous["ordinal"] == item.ordinal and previous["part"] == part, "source_changed"
            )
            saved = (
                db.execute(
                    "SELECT * FROM saved_media WHERE target=? AND author=? AND item=?",
                    (t["target"], self.author, item.key),
                ).fetchone()
                if self.author
                else None
            )
        if saved and storage.intact(
            storage.safe(self.store, saved["path"]), saved["size"], saved["hash"]
        ):
            if previous["state"] != "published":
                with self.tx() as db:
                    db.execute(
                        """UPDATE task_items SET state='skipped',name=?,size=?,hash=?,error=NULL
                        WHERE task=? AND item=?""",
                        (saved["path"], saved["size"], saved["hash"], self.tid, item.key),
                    )
            return
        require(previous["state"] != "published", "check_publication")
        if previous["state"] == "verified":
            path = storage.safe(
                self.store, storage.stage(self.store, self.tid, part) / previous["name"]
            )
            if storage.intact(path, previous["size"], previous["hash"]):
                if self.author:
                    storage.publish_media(self, item, part)
                return
            path.unlink(missing_ok=True)
        try:
            self.fetch(gallery, item, part)
        except Exception as exc:
            code = classify(exc).code
            with self.tx() as db:
                db.execute(
                    "UPDATE task_items SET state='failed',error=? WHERE task=? AND item=?",
                    (code, self.tid, item.key),
                )
                event(db, self.tid, code, item.key)
            raise
        if self.author:
            storage.publish_media(self, item, part)

    def finish(self):
        t = self.task
        with self.tx() as db:
            require(
                not db.execute(
                    "SELECT 1 FROM task_items WHERE task=? AND state NOT IN ('published','skipped')",
                    (self.tid,),
                ).fetchone(),
                "incomplete_scan",
            )
            if t["kind"] == "account" and t["mode"] != "range":
                require(
                    db.execute(
                        """UPDATE account_sources SET checked=max(coalesce(checked,0),?)
                    WHERE id=? AND generation=?""",
                        (t["end"], t["account_id"], t["generation"]),
                    ).rowcount,
                    "source_reset",
                )
            db.execute("UPDATE tasks SET phase='done',cursor=NULL WHERE id=?", (self.tid,))
            transition(db, self.tid, "completed")
        # Archives contain their own verified copy. Release the unpacked pages.
        staged = storage.safe(self.store, Path(".staging") / self.tid)
        if staged.is_dir():
            shutil.rmtree(staged, ignore_errors=True)

    def run(self, source=None):
        t = self.task
        storage.reconcile(self.store, self.tid)
        account = t["kind"] == "account"
        if not account:
            with self.tx(False) as db:
                done = db.execute(
                    "SELECT * FROM publications WHERE task=? AND state='done'", (self.tid,)
                ).fetchone()
            if done:
                require(
                    storage.matches(
                        storage.safe(self.store, done["path"]), json.loads(done["manifest"])
                    ),
                    "check_publication",
                )
                return self.finish()
        jar = credentials.load(self.store, t["site"], t["revision"]) if t["revision"] else []
        self.restore_page()
        gallery = source if source is not None else engine.Gallery(self, jar)
        selected = json.loads(t["media"])
        for item in gallery:
            if account:
                self.bind(item.author)
                if item.published >= t["end"] or (
                    t["start"] is not None and item.published < t["start"]
                ):
                    continue
            if item.kind not in selected:
                continue
            part = engine.numeric(item.post) if account else "gallery"
            self.process(gallery, item, part)
        require(gallery.completed, "incomplete_scan")
        if account:
            self.bind(gallery.author)
        else:
            require(self.visited, "empty_gallery")
        with self.tx(False) as db:
            require(
                all(
                    r[0] in self.visited
                    for r in db.execute("SELECT item FROM task_items WHERE task=?", (self.tid,))
                ),
                "source_changed",
            )
        if not account:
            require(t["expected_items"] in (None, len(self.visited)), "incomplete_scan")
            self.expect_items(len(self.visited))
            storage.publish(self, "gallery", gallery.title)
        self.finish()


def classify(exc):
    if isinstance(exc, Fault):
        return exc
    if isinstance(
        exc, (requests.exceptions.SSLError, requests.packages.urllib3.exceptions.SSLError)
    ):
        return Fault("tls_error")
    if isinstance(
        exc,
        (
            requests.RequestException,
            requests.packages.urllib3.exceptions.HTTPError,
            exception.HttpError,
        ),
    ):
        return Fault("network")
    if isinstance(exc, exception.AuthenticationError):
        return Fault("credential_invalid")
    if isinstance(exc, exception.NotFoundError):
        return Fault("not_found")
    if isinstance(exc, exception.AuthorizationError):
        return Fault("access_denied")
    if isinstance(exc, OSError):
        return Fault("low_space" if exc.errno == errno.ENOSPC else "volume_unavailable")
    return Fault("extraction_failed")


def execute(store, tid, attempt, source=None):
    job = None
    try:
        job = Job(store, tid, attempt)
        job.run(source)
    except Exception as exc:  # noqa: BLE001 - redact all upstream failures at the child boundary
        error = classify(exc)
        if (
            job
            and job.cursor
            and error.code in ("incomplete_scan", "unexpected_status", "extraction_failed")
        ):
            # Do not trust an expired cursor. Retry from the beginning with the
            # original time bounds and the index of verified media.
            with store.connection(True) as db:
                db.execute(
                    "UPDATE tasks SET cursor=NULL,pages=0 WHERE id=? AND attempt=?", (tid, attempt)
                )
            error = Fault("cursor_expired")
        failure(store, tid, attempt, error)


if __name__ == "__main__":
    os.umask(0o077)
    logging.basicConfig(handlers=[logging.NullHandler()])
    config.set(("cache",), "file", ":memory:")
    sys.addaudithook(engine.public_sockets)
    execute(Store(), *sys.argv[1:])
