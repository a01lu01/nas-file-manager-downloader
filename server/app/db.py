"""Single scheduler, short independent transactions for API and worker processes."""

import fcntl
import os
import re
import sqlite3
import time
from contextlib import closing, contextmanager
from pathlib import Path

from .models import Fault, Settings, require

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (
 id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL,
 global_pause INTEGER DEFAULT 0, gallery_pause INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS site_credentials (
 site TEXT PRIMARY KEY, revision TEXT NOT NULL, scope TEXT NOT NULL,
 entries INTEGER NOT NULL, updated REAL NOT NULL, invalid INTEGER DEFAULT 0,
 earliest_expiry INTEGER, last_verified REAL);
CREATE TABLE IF NOT EXISTS site_limits(site TEXT PRIMARY KEY, until REAL);
CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, created REAL, receipt TEXT);
CREATE TABLE IF NOT EXISTS account_sources(
 id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT, handle TEXT, scope TEXT,
 target TEXT, media TEXT, checked REAL, generation INTEGER DEFAULT 0, dir_name TEXT,
 UNIQUE(author,scope,target,media));
CREATE TABLE IF NOT EXISTS tasks (
 id TEXT PRIMARY KEY, batch_id TEXT REFERENCES batches(id), created REAL, updated REAL,
 request_key TEXT UNIQUE, fingerprint TEXT, dedupe TEXT, url TEXT, site TEXT, kind TEXT, handle TEXT,
 mode TEXT, start REAL, end REAL, scope TEXT, auth TEXT, revision TEXT,
 generation INTEGER DEFAULT 0, account_id INTEGER REFERENCES account_sources(id), media TEXT, target TEXT, output TEXT,
 status TEXT, phase TEXT DEFAULT 'queued', reason TEXT, attempt TEXT, retries INTEGER DEFAULT 0,
 next_run REAL DEFAULT 0, pages INTEGER DEFAULT 0, cursor TEXT, speed REAL DEFAULT 0, received INTEGER DEFAULT 0,
 expected_items INTEGER);
CREATE INDEX IF NOT EXISTS queue ON tasks(status,created);
CREATE INDEX IF NOT EXISTS batch ON tasks(batch_id);
CREATE INDEX IF NOT EXISTS account_tasks ON tasks(account_id,generation);
CREATE TABLE IF NOT EXISTS task_items(
 task TEXT REFERENCES tasks(id) ON DELETE CASCADE, item TEXT, part TEXT, ordinal INTEGER,
 kind TEXT, published REAL, state TEXT, size INTEGER DEFAULT 0, hash TEXT, name TEXT, error TEXT, page INTEGER, retries INTEGER DEFAULT 0,
 PRIMARY KEY(task,item));
CREATE TABLE IF NOT EXISTS task_events(
 id INTEGER PRIMARY KEY, task TEXT REFERENCES tasks(id) ON DELETE CASCADE, at REAL,
 code TEXT, item TEXT);
CREATE INDEX IF NOT EXISTS events ON task_events(task,id);
CREATE TABLE IF NOT EXISTS publications(
 task TEXT REFERENCES tasks(id) ON DELETE CASCADE, part TEXT, path TEXT, manifest TEXT,
 state TEXT, PRIMARY KEY(task,part));
CREATE TABLE IF NOT EXISTS file_transfers(
 task TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, source TEXT, source_host TEXT,
 plaintext INTEGER NOT NULL, filename TEXT, requested TEXT, expected_sha256 TEXT,
 written INTEGER DEFAULT 0, total INTEGER, etag TEXT, resource TEXT, resume_support TEXT DEFAULT 'unknown',
 sha256 TEXT, verification TEXT DEFAULT 'pending', revision INTEGER DEFAULT 0, complete INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS scan_pages(
 task TEXT REFERENCES tasks(id) ON DELETE CASCADE, page INTEGER, cursor_hash TEXT,
 PRIMARY KEY(task,page), UNIQUE(task,cursor_hash));
CREATE TABLE IF NOT EXISTS saved_media(
 target TEXT, author TEXT, item TEXT, path TEXT, hash TEXT, size INTEGER,
 PRIMARY KEY(target,author,item));
"""


class Store:
    def __init__(self, config=None, downloads=None):
        self.config = Path(config or os.getenv("CONFIG_DIR", "/data/config")).absolute()
        self.root = Path(downloads or os.getenv("DOWNLOAD_DIR", "/data/downloads")).absolute()
        self.cookies = self.config / "cookies"
        self.sources = self.config / "sources"
        self.db = self.config / "downloader.sqlite3"

    @contextmanager
    def owner(self):
        require(
            self.config.is_dir() and self.config.resolve() == self.config,
            "missing_config",
        )
        require(
            self.root not in (self.config, *self.config.parents)
            and self.config not in self.root.parents,
            "overlapping_volumes",
        )
        with (self.config / "instance.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.cookies.mkdir(exist_ok=True, mode=0o700)
            require(
                not self.cookies.is_symlink() and not self.db.is_symlink(),
                "unsafe_config",
            )
            self.cookies.chmod(0o700)
            self.sources.mkdir(exist_ok=True, mode=0o700)
            require(not self.sources.is_symlink(), "unsafe_config")
            self.sources.chmod(0o700)
            with self.connection() as db:
                db.commit()
                db.execute("PRAGMA journal_mode=WAL")
                db.executescript(SCHEMA)
                db.execute("BEGIN IMMEDIATE")
                self.upgrade_credentials(db)
                # Existing paths and intent manifests must remain valid across upgrades.
                if "dir_name" not in {
                    r["name"] for r in db.execute("PRAGMA table_info(account_sources)")
                }:
                    db.execute("ALTER TABLE account_sources ADD COLUMN dir_name TEXT")
                for table, additions in {
                    "tasks": {
                        "expected_items": "INTEGER",
                        "channel": "TEXT NOT NULL DEFAULT 'gallery'",
                        "engine": "TEXT NOT NULL DEFAULT 'gallery-dl'",
                        "scan_complete": "INTEGER DEFAULT 0",
                        "excluded": "TEXT DEFAULT '{}'",
                        "scan_title": "TEXT",
                        "cooldown_key": "TEXT",
                    },
                    "settings": {
                        "files_pause": "INTEGER DEFAULT 0",
                        "revision": "INTEGER DEFAULT 0",
                    },
                    "task_items": {"post": "TEXT"},
                    "file_transfers": {"live_written": "INTEGER"},
                }.items():
                    columns = {r["name"] for r in db.execute(f"PRAGMA table_info({table})")}
                    for column, definition in additions.items():
                        if column not in columns:
                            db.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
                            if column == "scan_complete":
                                # Old cursors covered processed pages, not a committed inventory.
                                db.execute(
                                    "UPDATE tasks SET cursor=NULL,pages=0 WHERE status!='completed'"
                                )
                                db.execute(
                                    "UPDATE tasks SET scan_complete=1 WHERE status='completed'"
                                )
                db.execute("CREATE INDEX IF NOT EXISTS ready ON tasks(channel,status,next_run)")
                db.execute("UPDATE tasks SET cooldown_key=site WHERE cooldown_key IS NULL")
                live = {
                    r[0]
                    for r in db.execute(
                        "SELECT source FROM file_transfers WHERE source IS NOT NULL"
                    )
                }
                for path in self.sources.iterdir():
                    if re.fullmatch(r"[0-9a-f]{32}", path.name) and path.name not in live:
                        path.unlink()
                db.execute(
                    "INSERT OR IGNORE INTO settings(id,config) VALUES(1,?)",
                    (Settings().model_dump_json(),),
                )
                self.db.chmod(0o600)
                active = {
                    r["revision"] for r in db.execute("SELECT revision FROM site_credentials")
                }
                for path in self.cookies.glob("*.txt"):
                    if re.fullmatch(r"[0-9a-f]{32}", path.stem) and path.stem not in active:
                        path.unlink()
            yield lock

    def upgrade_credentials(self, db):
        """Upgrade the original credential table under the instance lock."""
        columns = {row["name"] for row in db.execute("PRAGMA table_info(site_credentials)")}
        if "last_verified" not in columns:
            db.execute("ALTER TABLE site_credentials ADD COLUMN last_verified REAL")
        if "earliest_expiry" in columns:
            return
        from .credentials import earliest_expiry, load

        db.execute("ALTER TABLE site_credentials ADD COLUMN earliest_expiry INTEGER")
        for row in db.execute("SELECT site,revision,updated FROM site_credentials").fetchall():
            try:
                jar = load(self, row["site"], row["revision"], as_of=row["updated"])
            except Fault:
                # Preserve unreadable revisions and let the existing recovery flow handle them.
                db.execute("UPDATE site_credentials SET invalid=1 WHERE site=?", (row["site"],))
                hold_site(db, row["site"], "credential_unavailable")
                continue
            db.execute(
                "UPDATE site_credentials SET earliest_expiry=? WHERE site=?",
                (earliest_expiry(jar), row["site"]),
            )

    @contextmanager
    def connection(self, write=False):
        with closing(sqlite3.connect(self.db, timeout=5, isolation_level=None)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA busy_timeout=5000")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db
            db.commit()


def settings(db):
    return Settings.model_validate_json(db.execute("SELECT config FROM settings").fetchone()[0])


def paused(db, channel="gallery"):
    flag = "files_pause" if channel == "files" else "gallery_pause"
    return bool(db.execute(f"SELECT global_pause OR {flag} FROM settings").fetchone()[0])


def event(db, task, code, item=None):
    cur = db.execute(
        "INSERT INTO task_events(task,at,code,item) VALUES(?,?,?,?)",
        (task, time.time(), code, item),
    )
    if cur.lastrowid % 128 == 0:
        db.execute(
            """DELETE FROM task_events WHERE task=? AND id<=(
            SELECT id FROM task_events WHERE task=? ORDER BY id DESC LIMIT 1 OFFSET 2048)""",
            (task, task),
        )


def task_row(db, task):
    row = db.execute("SELECT * FROM tasks WHERE id=?", (task,)).fetchone()
    require(row, "task_not_found", 404)
    return row


def transition(db, task, status, reason=None):
    db.execute("UPDATE file_transfers SET live_written=NULL WHERE task=?", (task,))
    db.execute(
        "UPDATE tasks SET status=?,reason=?,attempt=NULL,speed=0,updated=? WHERE id=?",
        (status, reason, time.time(), task),
    )
    event(db, task, reason or status)


def hold_site(db, site, reason):
    for row in db.execute(
        """SELECT id FROM tasks WHERE site=? AND auth='cookie' AND
      (status IN ('running','pending','cooling_down') OR (status='paused' AND reason='system'))""",
        (site,),
    ).fetchall():
        transition(db, row["id"], "paused", reason)
