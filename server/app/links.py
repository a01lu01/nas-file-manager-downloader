"""File admission and private, single-task source lifecycle."""

import ipaddress
import os
import re
import uuid
from email.message import Message
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlsplit

from . import engine, sites, storage
from .db import event, paused, settings, task_row, transition
from .models import Fault, directory, require


def check_url(url, allow_http=False):
    require(
        isinstance(url, str) and len(url) <= 8192 and not re.search(r"[\s\\\x00-\x1f\x7f#]", url),
        "unsupported_url",
    )
    try:
        u = urlsplit(url)
        host = u.hostname
        port = u.port
    except ValueError:
        raise Fault("unsupported_url") from None
    require(host and u.scheme in ("https", "http") and u.username is None, "unsupported_url")
    if u.scheme == "http":
        require(allow_http and "?" not in url, "http_disabled")
    require(
        port is None or port == (443 if u.scheme == "https" else 80),
        "blocked_destination",
    )
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        require(
            sites.valid_host(host)
            and not host.endswith((".local", ".localhost", ".internal", ".home.arpa")),
            "blocked_destination",
        )
        netloc = host
    else:
        engine.public_address(ip)
        netloc = f"[{host}]" if ip.version == 6 else host
    require(
        u.netloc.lower() == (netloc if port is None else f"{netloc}:{port}"),
        "blocked_destination",
    )
    return u


def safe_name(name, automatic=False):
    require(
        name
        and len(name.encode()) <= 180
        and name == name.strip()
        and not name.startswith(".")
        and not name.endswith(".")
        and not re.search(r'[\x00-\x1f\x7f-\x9f/\\:*?"<>|\u202a-\u202e\u2066-\u2069]', name)
        and not re.fullmatch(r"(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", name),
        "invalid_filename",
    )
    if automatic:
        require(
            not re.search(
                r"(?i)(?:token|signature|secret|credential|auth|key)[_=-]|[a-z0-9_-]{30,}",
                name,
            ),
            "invalid_filename",
        )
    return name


def choose_name(requested, disposition, url, tid):
    if requested:
        return safe_name(requested)
    msg = Message()
    candidates = []
    if disposition and len(disposition) < 2048:
        try:
            msg["Content-Disposition"] = disposition
            candidates.append(msg.get_filename())
        except (ValueError, UnicodeError, LookupError):
            pass
    candidates.append(unquote(urlsplit(url).path.rsplit("/", 1)[-1]))
    # Some origins reflect a signed parameter in a suggested download name.
    private_values = [value for _, value in parse_qsl(urlsplit(url).query) if len(value) >= 6]
    for name in candidates:
        if name and any(secret in name for secret in private_values):
            continue
        try:
            return safe_name(name, True)
        except (Fault, UnicodeError):
            continue
    return tid + ".bin"


def normalize(entry, cfg):
    u = check_url(entry.url, cfg.allow_http)
    target = directory(
        cfg.default_target_subdir if entry.target_subdir is None else entry.target_subdir
    )
    for part in target.split("/") if target else ():
        safe_name(part)
    name = safe_name(entry.filename) if entry.filename is not None else None
    sha = entry.expected_sha256
    if sha is not None:
        require(re.fullmatch("[0-9a-fA-F]{64}", sha), "invalid_sha256")
        sha = sha.lower()
    return {
        "source_host": u.hostname,
        "plaintext": u.scheme == "http",
        "filename": name,
        "expected_sha256": sha,
        "target": target,
    }


def save(store, url):
    rid = uuid.uuid4().hex
    with os.fdopen(
        os.open(store.sources / rid, os.O_WRONLY | os.O_EXCL | os.O_CREAT, 0o600), "wb"
    ) as f:
        f.write(url.encode())
        f.flush()
        os.fsync(f.fileno())
    fd = os.open(store.sources, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return rid


def load(store, rid):
    require(rid and re.fullmatch("[0-9a-f]{32}", rid), "source_unavailable")
    p = store.sources / rid
    require(not p.is_symlink() and p.is_file(), "source_unavailable")
    return p.read_text()


def insert(store, db, tid, entry, data):
    rid = save(store, entry.url)
    db.execute(
        """INSERT INTO file_transfers(task,source,source_host,plaintext,requested,filename,expected_sha256)
        VALUES(:task,:source,:source_host,:plaintext,:filename,:filename,:expected_sha256)""",
        dict(data, task=tid, source=rid),
    )


def view(db, tid):
    f = db.execute(
        """SELECT source_host,plaintext,filename,coalesce(live_written,written) AS written_bytes,written AS checkpoint_bytes,total AS total_bytes,
        resume_support,verification,sha256,expected_sha256,revision AS file_revision FROM file_transfers WHERE task=?""",
        (tid,),
    ).fetchone()
    return dict(f, plaintext=bool(f["plaintext"]))


def restart(store, tid, body):
    require(body.confirm, "confirm_restart", 409)
    with store.connection(True) as db:
        t = task_row(db, tid)
        require(t["channel"] == "files", "invalid_state", 409)
        f = db.execute("SELECT * FROM file_transfers WHERE task=?", (tid,)).fetchone()
        require(
            f["revision"] == body.file_revision
            and t["status"] in ("failed", "paused")
            and not t["attempt"],
            "invalid_state",
            409,
        )
        require(
            not db.execute("SELECT 1 FROM publications WHERE task=?", (tid,)).fetchone(),
            "check_publication",
            409,
        )
        cfg = settings(db)
        require(cfg.channels.files.enabled, "channel_disabled", 409)
        url = body.url if body.url is not None else load(store, f["source"])
        u = check_url(url, cfg.channels.files.allow_http)
        storage.check_disk(store, cfg, t["target"], channel="files")
        rid = save(store, url)
        db.execute(
            """UPDATE file_transfers SET source=?,source_host=?,plaintext=?,written=0,total=NULL,etag=NULL,resource=NULL,
            resume_support='unknown',sha256=NULL,verification='pending',complete=0,revision=revision+1 WHERE task=?""",
            (rid, u.hostname, u.scheme == "http", tid),
        )
        db.execute(
            "UPDATE tasks SET cooldown_key=?,url=?,phase='queued',retries=0,next_run=0 WHERE id=?",
            ("file:" + u.hostname, u.hostname, tid),
        )
        blocked = paused(db, "files")
        transition(db, tid, "paused" if blocked else "pending", "system" if blocked else None)
        event(db, tid, "restart_file")
    # A distinct generation prevents appending bytes from an older source even on crash.
    if f["source"]:
        (store.sources / f["source"]).unlink(missing_ok=True)
    old = storage.safe(store, Path(".staging") / tid / "file" / ("transfer-" + str(f["revision"])))
    old.unlink(missing_ok=True)
    return {
        "id": tid,
        "status": "paused" if blocked else "pending",
        "file_revision": f["revision"] + 1,
    }
