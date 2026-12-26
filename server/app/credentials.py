"""Private, immutable credential revisions. Only the worker reads their values."""

import os
import re
import time
import uuid
from urllib.parse import unquote

from .db import hold_site
from .models import Fault, digest, require

MAX_SIZE = 512 * 1024
HOSTS = {"x": {"x.com", "api.x.com"}, "artstation": {"www.artstation.com", "artstation.com"}}


def earliest_expiry(jar):
    return min((expires for *_, expires in jar if expires), default=None)


def parse(site, raw, *, as_of=None):
    if as_of is None:
        as_of = time.time()
    require(len(raw) <= MAX_SIZE, "file_too_large", 413)
    try:
        lines = raw.decode("utf-8-sig").splitlines()
    except UnicodeDecodeError:
        raise Fault("invalid_cookie_file") from None
    jar = []
    for line in lines:
        if not line or (line.startswith("#") and not line.startswith("#HttpOnly_")):
            continue
        parts = line.removeprefix("#HttpOnly_").split("\t")
        require(len(parts) == 7, "invalid_cookie_file")
        domain, sub, path, secure, expiry, name, value = parts
        domain = domain.lower()
        require(domain.removeprefix(".") in HOSTS[site], "unrelated_domain")
        require(
            sub in ("TRUE", "FALSE")
            and domain.startswith(".") == (sub == "TRUE")
            and secure in ("TRUE", "FALSE")
            and re.fullmatch(r"/[!-~]*", path)
            and re.fullmatch(r"[0-9]{1,12}", expiry)
            and re.fullmatch(r"[\w.-]+", name, re.ASCII)
            and re.fullmatch(r"[!-:<>-~]*", value),
            "invalid_cookie_file",
        )
        if not int(expiry) or int(expiry) > as_of:
            jar.append((domain, path, name, value, int(expiry)))
    require(jar, "cookie_expired")
    return jar


def scope(site, jar, revision):
    if site == "x":
        for domain, path, name, value, _ in jar:
            if domain in (".x.com", "x.com") and path == "/" and name == "twid":
                m = re.fullmatch(r"u=([0-9]+)", unquote(value).strip('"'))
                if m:
                    return digest([site, m[1]])
    # No reliable login identifier. Never join histories across unknown identities.
    return revision


def get(db, site):
    return db.execute("SELECT * FROM site_credentials WHERE site=?", (site,)).fetchone()


def load(store, site, revision, *, as_of=None):
    path = store.cookies / (revision + ".txt")
    try:
        require(
            not path.is_symlink() and path.stat().st_mode & 0o077 == 0, "credential_unavailable"
        )
        return parse(site, path.read_bytes(), as_of=as_of)
    except (OSError, Fault):
        raise Fault("credential_unavailable") from None


def replace(store, site, raw, confirm):
    revision = uuid.uuid4().hex
    if raw is not None:
        jar = parse(site, raw)
    with store.connection(True) as db:
        old = get(db, site)
        require(old or raw is not None, "no_credential", 404)
        affected = db.execute(
            """SELECT count(*) FROM tasks WHERE site=? AND auth='cookie'
            AND status IN ('running','pending','paused','cooling_down')""",
            (site,),
        ).fetchone()[0]
        require(not old or confirm == affected, "confirm_affected_tasks", 409)
        if raw is not None:
            path = store.cookies / (revision + ".txt")
            with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as f:
                f.write(raw)
                f.flush()
                os.fsync(f.fileno())
            db.execute(
                """INSERT OR REPLACE INTO site_credentials
                   (site,revision,scope,entries,updated,earliest_expiry)
                   VALUES(?,?,?,?,?,?)""",
                (
                    site,
                    revision,
                    scope(site, jar, revision),
                    len(jar),
                    time.time(),
                    earliest_expiry(jar),
                ),
            )
        else:
            db.execute("DELETE FROM site_credentials WHERE site=?", (site,))
        hold_site(db, site, "credential_changed" if raw is not None else "credential_required")
    if old:
        (store.cookies / (old["revision"] + ".txt")).unlink(missing_ok=True)
    return {"site": site, "affected": affected, "imported": raw is not None}
