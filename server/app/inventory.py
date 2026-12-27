"""Commit only complete pages. Ephemeral delivery URLs stay in the current process."""

import json
import re

from . import engine
from .db import event
from .models import digest, require


class Inventory:
    def init_scan(self):
        self.rows = {}
        self.pending = []
        self.declared = None
        self.excluded = {}
        self.frozen = bool(self.task["scan_complete"])
        self.ordinals = {}
        self.scan_order = []

    def exclude(self, reason):
        self.excluded[reason] = self.excluded.get(reason, 0) + 1

    def expect_items(self, count):
        if self.task["kind"] != "account" and count is not None:
            require(type(count) is int and 0 < count < 2**63, "incomplete_scan")
            self.declared = count

    def restore_page(self):
        t = self.task
        if t["kind"] != "account" or not t["account_id"]:
            return
        with self.tx(False) as db:
            author = db.execute(
                "SELECT author FROM account_sources WHERE id=?", (t["account_id"],)
            ).fetchone()[0]
            saved = db.execute(
                "SELECT * FROM task_items WHERE task=? ORDER BY rowid", (self.tid,)
            ).fetchall()
        self.bind(author)
        if t["cursor"] and not self.frozen:
            self.cursor = t["cursor"]
            self.page_no = t["pages"]
            self.excluded = json.loads(t["excluded"])
            for r in saved:
                if r["post"] and r["page"] <= self.page_no:
                    self.visited.add(r["item"])

    def page(self, cursor):
        if self.frozen:
            return
        self.page_no += 1
        with self.tx() as db:
            if self.page_no == 1:
                db.execute("DELETE FROM scan_pages WHERE task=?", (self.tid,))
            result = db.execute(
                "INSERT OR IGNORE INTO scan_pages VALUES(?,?,?)",
                (self.tid, self.page_no, digest(cursor) if cursor else None),
            )
            require(result.rowcount, "incomplete_scan")
            for item in self.pending:
                part = item.post if self.author else "gallery"
                # A changed slot or type is never silently substituted for a previous item.
                written = db.execute(
                    """INSERT INTO task_items(task,item,part,ordinal,kind,published,page,state,post)
                    VALUES(?,?,?,?,?,?,?,'pending',?)
                    ON CONFLICT(task,item) DO UPDATE SET post=excluded.post,page=excluded.page
                    WHERE ordinal=excluded.ordinal AND kind=excluded.kind AND part=excluded.part
                      AND (post IS NULL OR (post=excluded.post AND published=excluded.published))""",
                    (
                        self.tid,
                        item.key,
                        part,
                        item.ordinal,
                        item.kind,
                        item.published,
                        self.page_no,
                        item.post,
                    ),
                )
                require(written.rowcount, "source_changed")
            db.execute(
                "UPDATE tasks SET pages=?,cursor=?,excluded=? WHERE id=?",
                (self.page_no, cursor, json.dumps(self.excluded), self.tid),
            )
            event(db, self.tid, "page_scanned")
        self.pending.clear()

    def enumerate_items(self, gallery):
        t = self.task
        account = t["kind"] == "account"
        selected = json.loads(t["media"])
        for item in gallery:
            require(
                re.fullmatch(r"[A-Za-z0-9_-]{1,90}", item.key) and 0 < item.ordinal < 2**31,
                "invalid_identifier",
            )
            if account:
                self.bind(item.author)
                engine.numeric(item.post)
                if item.published >= t["end"] or (
                    t["start"] is not None and item.published < t["start"]
                ):
                    self.exclude("outside_range")
                    continue
            if item.kind not in selected:
                self.exclude("media_filter")
                continue
            if item.key in self.visited:
                self.exclude("duplicate")
                continue
            if not account:
                require(item.ordinal not in self.ordinals, "source_changed")
                self.ordinals[item.ordinal] = item.key
            self.visited.add(item.key)
            self.scan_order.append(item.key)
            self.rows[item.key] = item
            if not self.frozen:
                self.pending.append(item)
        require(gallery.completed, "incomplete_scan")
        if account:
            self.bind(gallery.author)
        else:
            require(self.visited, "empty_gallery")
        if self.pending or not self.page_no:
            self.page(None)
        require(self.declared in (None, len(self.visited)), "incomplete_scan")
        require(t["expected_items"] in (None, len(self.visited)), "source_changed")
        with self.tx() as db:
            records = db.execute(
                "SELECT * FROM task_items WHERE task=? ORDER BY rowid", (self.tid,)
            ).fetchall()
            require({r["item"] for r in records} == self.visited, "source_changed")
            if not account:
                require(self.scan_order == [r["item"] for r in records], "source_changed")
            for r in records:
                item = self.rows.get(r["item"])
                if item:
                    require(
                        r["ordinal"] == item.ordinal
                        and r["kind"] == item.kind
                        and r["post"] == item.post
                        and r["published"] == item.published,
                        "source_changed",
                    )
            if not self.frozen:
                db.execute(
                    """UPDATE tasks SET scan_complete=1,expected_items=?,scan_title=?,cursor=NULL,
                    phase='downloading',excluded=? WHERE id=?""",
                    (
                        len(records),
                        gallery.title[:240],
                        json.dumps(self.excluded),
                        self.tid,
                    ),
                )
                t.update(
                    expected_items=len(records),
                    scan_title=gallery.title[:240],
                    scan_complete=1,
                )
                event(db, self.tid, "scan_complete")
        self.cursor = None

    def inventory(self, gallery):
        self.restore_page()
        if not self.frozen or self.task["kind"] != "account":
            self.phase("scanning")
            self.enumerate_items(gallery)
        else:
            # Never expand an already confirmed account list on retry.
            require(self.author, "different_identity")
        with self.tx(False) as db:
            records = db.execute(
                "SELECT * FROM task_items WHERE task=? ORDER BY rowid", (self.tid,)
            ).fetchall()
        require(len(records) == self.task["expected_items"], "incomplete_scan")
        self.visited.clear()
        self.phase("downloading")
        for r in records:
            item = self.rows.get(r["item"])
            if not item:
                item = engine.MediaFile(
                    r["item"],
                    r["post"],
                    self.author,
                    r["published"],
                    r["kind"],
                    r["ordinal"],
                    (),
                )
            self.process(gallery, item, r["part"])

    def refresh_account(self, gallery, item):
        # A resumed account has only stable post/media IDs. Re-query the original post
        # through its normal extractor and verify author, kind and timestamp.
        if isinstance(gallery, engine.Gallery):
            from copy import copy

            single = copy(self)
            single.cursor = None
            single.frozen = True
            single.task = dict(
                self.task,
                kind="post",
                url=f"https://x.com/{self.task['handle']}/status/{item.post}",
            )
            source = engine.Gallery(single, gallery.jar)
        else:
            source = gallery
        try:
            items = list(source)
        finally:
            if isinstance(source, engine.Gallery):
                source.media.close()
        require(source.completed, "incomplete_scan")
        for current in items:
            if current.key == item.key:
                require(
                    (
                        current.author,
                        current.post,
                        current.kind,
                        current.ordinal,
                        current.published,
                    )
                    == (
                        item.author,
                        item.post,
                        item.kind,
                        item.ordinal,
                        item.published,
                    ),
                    "source_changed",
                )
                return current.urls
        require(False, "missing_media")
