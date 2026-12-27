"""Private credential revisions. Local checks and workers never return cookie values."""

import json
import math
import os
import re
import time
import uuid

from . import sites
from .db import hold_site
from .models import Fault, digest, require

MAX_SIZE = 512 * 1024
_PATH_RE = re.compile(r"/[!-~]*")
_NAME_RE = re.compile(r"[\w.-]+", re.ASCII)
# RFC 6265 cookie-octet plus quotes and '=' (0x3D), excluding ';' (0x3B), whitespace, and CTLs.
_VALUE_RE = re.compile(r"[!-:<-~]*")
_EXPIRY_NUM_RE = re.compile(r"^(?:-1|[0-9]{1,15}(?:\.[0-9]{1,9})?)$")


def earliest_expiry(jar):
    return min((expires for *_, expires in jar if expires), default=None)


def _parse_expiry(raw):
    if raw is None or raw == "":
        return 0
    if isinstance(raw, bool):
        raise Fault("invalid_cookie_structure")
    if isinstance(raw, (int, float)):
        if not math.isfinite(raw):
            raise Fault("invalid_cookie_structure")
        if raw == -1:
            return 0
        if raw < 0:
            raise Fault("invalid_cookie_structure")
        value = int(raw)
    elif isinstance(raw, str):
        text = raw.strip()
        if not text or text == "-1":
            return 0
        require(_EXPIRY_NUM_RE.fullmatch(text), "invalid_cookie_structure")
        value = int(float(text))
    else:
        raise Fault("invalid_cookie_structure")
    if value >= 10**15:
        raise Fault("invalid_cookie_structure")
    if value >= 10**12:
        value //= 1000
    return value


def _validate_entry(allowed, domain, include_subdomains, path, name, value, expiry):
    require(isinstance(domain, str) and domain, "invalid_cookie_structure")
    host = domain.strip().lower().removeprefix(".")
    require(host in allowed, "unrelated_domain")
    normalized_domain = "." + host if include_subdomains else host
    require(
        isinstance(path, str) and isinstance(name, str) and isinstance(value, str),
        "invalid_cookie_structure",
    )
    require(
        _PATH_RE.fullmatch(path) and _NAME_RE.fullmatch(name) and _VALUE_RE.fullmatch(value),
        "invalid_cookie_chars",
    )
    return (normalized_domain, path, name, value, expiry)


def _parse_json(allowed, text, as_of):
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        raise Fault("invalid_cookie_structure") from None
    require(isinstance(data, list) and data, "invalid_cookie_structure")
    jar = []
    seen = 0
    for item in data:
        require(isinstance(item, dict), "invalid_cookie_structure")
        domain = item.get("domain")
        require(isinstance(domain, str) and domain, "invalid_cookie_structure")
        host_only = item.get("hostOnly")
        if host_only is None:
            include_subdomains = domain.strip().startswith(".")
        else:
            require(isinstance(host_only, bool), "invalid_cookie_structure")
            include_subdomains = not host_only
        path = item.get("path", "/")
        name = item.get("name")
        value = item.get("value")
        session = item.get("session")
        if session is not None:
            require(isinstance(session, bool), "invalid_cookie_structure")
        if session is True:
            expiry = 0
        elif "expirationDate" in item:
            expiry = _parse_expiry(item.get("expirationDate"))
        elif "expires" in item:
            expiry = _parse_expiry(item.get("expires"))
        else:
            expiry = 0
        entry = _validate_entry(allowed, domain, include_subdomains, path, name, value, expiry)
        seen += 1
        if not expiry or expiry > as_of:
            jar.append(entry)
    require(seen > 0, "invalid_cookie_structure")
    require(jar, "cookie_expired")
    return jar


def _parse_netscape(allowed, text, as_of):
    jar = []
    seen = 0
    for line in text.splitlines():
        if not line or (line.startswith("#") and not line.startswith("#HttpOnly_")):
            continue
        parts = line.removeprefix("#HttpOnly_").split("\t")
        require(len(parts) == 7, "invalid_cookie_structure")
        domain, sub, path, secure, expiry_raw, name, value = parts
        sub_upper = sub.upper()
        secure_upper = secure.upper()
        require(
            sub_upper in ("TRUE", "FALSE") and secure_upper in ("TRUE", "FALSE"),
            "invalid_cookie_structure",
        )
        expiry = _parse_expiry(expiry_raw)
        entry = _validate_entry(allowed, domain, sub_upper == "TRUE", path, name, value, expiry)
        seen += 1
        if not expiry or expiry > as_of:
            jar.append(entry)
    require(seen > 0, "invalid_cookie_structure")
    require(jar, "cookie_expired")
    return jar


def parse(site, raw, *, as_of=None):
    allowed = sites.get(site).transport.cookies
    require(allowed, "cookie_unsupported")
    if as_of is None:
        as_of = time.time()
    require(len(raw) <= MAX_SIZE, "file_too_large", 413)
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise Fault("invalid_cookie_encoding") from None
    stripped = text.lstrip()
    if stripped.startswith("["):
        return _parse_json(allowed, stripped, as_of)
    return _parse_netscape(allowed, text, as_of)


def scope(site, jar, revision):
    identity = sites.get(site).identity
    user = identity(jar) if identity else None
    # No reliable login identifier. Never join histories across unknown identities.
    return digest([site, user]) if user is not None else revision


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


def usable(store, definition, revision):
    """Local preflight only. Never infer a live login from an imported revision."""
    try:
        jar = load(store, definition.key, revision)
    except Fault:
        return False
    for host, required in definition.required_tokens:
        names = {
            name
            for domain, path, name, value, _ in jar
            if path == "/" and value and domain in (host, "." + host)
        }
        if not names.issuperset(required):
            return False
    return True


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
