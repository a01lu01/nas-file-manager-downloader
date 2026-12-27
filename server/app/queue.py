"""Transactional admission, transitions, scheduling and retry policy."""

import json
import time
import uuid

from pydantic import ValidationError

from . import credentials, links, sites
from .db import event, hold_site, paused, settings, task_row, transition
from .models import Entry, Fault, FileEntry, bounds, digest, directory, require
from .storage import check_disk

ACTIVE = ("pending", "running", "cooling_down")
TERMINAL = ("failed", "completed", "cancelled")
CONTROLLED = """status IN ('running','pending','cooling_down')
    OR (status='paused' AND reason='system')"""


def affected(db, channel):
    return [
        r[0]
        for r in db.execute(
            f"SELECT id FROM tasks WHERE channel=? AND ({CONTROLLED}) ORDER BY id",
            (channel,),
        )
    ]


def impact(db):
    revision = db.execute("SELECT revision FROM settings").fetchone()[0]
    ids = {c: affected(db, c) for c in ("gallery", "files")}
    return {
        "revision": revision,
        "channels": {
            c: {"count": len(rows), "token": digest([revision, c, rows])} for c, rows in ids.items()
        },
    }


def gallery_impact(db):
    return len(affected(db, "gallery"))


def normalize(db, entry, cfg, store, usable):
    source = None
    if entry.account_id:
        source = db.execute(
            "SELECT * FROM account_sources WHERE id=?", (entry.account_id,)
        ).fetchone()
        require(source and not entry.url, "invalid_account")
        require(
            all(
                x is None
                for x in (
                    entry.auth,
                    entry.media,
                    entry.target_subdir,
                    entry.output_format,
                )
            ),
            "account_options_locked",
        )
        entry = entry.model_copy(
            update={
                "url": sites.historical_url(source["handle"]),
                "auth": "cookie",
                "media": json.loads(source["media"]),
                "target_subdir": source["target"],
            }
        )
    definition, kind, url, name = sites.identify(entry.url)
    site = definition.key
    require(entry.mode == "all" or kind == "account", "invalid_mode")
    start, end = bounds(entry)
    require(start is None or start < time.time(), "future_range")
    if entry.mode == "incremental":
        require(source and source["checked"] is not None, "full_scan_required")
        start = source["checked"]
    needs_auth = kind in definition.cookie_required
    automatic = entry.auth in (None, "auto")
    cred = None
    if entry.auth != "public" and definition.transport.cookies:
        cred = credentials.get(db, site)
        if cred and cred["invalid"]:
            cred = None
        if cred:
            # Cache a boolean only, scoped to this one preflight/submission transaction.
            if site not in usable:
                usable[site] = credentials.usable(store, definition, cred["revision"])
            if not usable[site]:
                cred = None
    auth = entry.auth
    if automatic:
        auth = "cookie" if needs_auth or cred else "public"
    require(auth == "cookie" or not needs_auth, "cookie_required")
    require(auth == "public" or definition.transport.cookies, "cookie_unsupported")
    if source and cred:
        require(cred["scope"] == source["scope"], "different_identity")
    output = entry.output_format or ("folder" if kind == "account" else cfg.output_format)
    require(kind != "account" or output == "folder", "account_folder_only")
    media = sorted(set(entry.media or definition.media))
    require(set(media).issubset(definition.media), "unsupported_media")
    return {
        "site": site,
        "kind": kind,
        "url": url,
        "handle": name,
        "mode": entry.mode,
        "start": start,
        "end": end,
        "target": directory(
            cfg.default_target_subdir if entry.target_subdir is None else entry.target_subdir
        ),
        "auth": auth,
        "output": output,
        "media": json.dumps(media),
        "revision": cred["revision"] if cred else None,
        "scope": source["scope"] if source else (cred["scope"] if cred else None),
        "account_id": entry.account_id,
        "generation": source["generation"] if source else 0,
    }


def submit(store, rows, preview=False):
    require(1 <= len(rows) <= 100, "batch_size")
    channels = {
        r.get("channel", "gallery")
        for r in rows
        if isinstance(r, dict) and r.get("channel", "gallery") in ("files", "gallery")
    }
    require(len(channels) <= 1, "mixed_channels")
    results = []
    seen = set()
    usable = {}
    batch = uuid.uuid4().hex
    created = False
    with store.connection(not preview) as db:
        cfg = settings(db)
        for index, raw in enumerate(rows):
            answer = {"row": index + 1}
            results.append(answer)
            try:
                require(isinstance(raw, dict), "invalid_entry")
                channel = raw.get("channel", "gallery")
                require(channel in ("gallery", "files"), "invalid_channel")
                file = channel == "files"
                # Keep the 0.1.2 fingerprint byte for byte, including omitted defaults.
                entry = (
                    FileEntry.model_validate(raw)
                    if file
                    else Entry.model_validate({k: v for k, v in raw.items() if k != "channel"})
                )
                fingerprint = digest(entry.model_dump())
                if not preview:
                    require(entry.request_key, "request_key_required")
                    old = db.execute(
                        "SELECT id,fingerprint,dedupe,batch_id,status FROM tasks WHERE request_key=?",
                        (entry.request_key,),
                    ).fetchone()
                    if old:
                        require(fingerprint == old["fingerprint"], "key_conflict")
                        seen.add(old["dedupe"])
                        answer.update(
                            task_id=old["id"],
                            batch_id=old["batch_id"],
                            status=old["status"],
                            replayed=True,
                        )
                        continue
                if file:
                    params = links.normalize(entry, cfg.channels.files)
                    key = digest([channel, entry.url, params])
                    data = {
                        "channel": channel,
                        "engine": "http-stream",
                        "kind": "file",
                        "url": params["source_host"],
                        "cooldown_key": "file:" + params["source_host"],
                        "target": params["target"],
                    }
                    answer.update(channel=channel, kind="file", **params)
                else:
                    data = normalize(db, entry, cfg, store, usable)
                    answer.update(
                        {
                            k: data[k]
                            for k in (
                                "site",
                                "kind",
                                "mode",
                                "auth",
                                "handle",
                                "start",
                                "end",
                                "target",
                                "output",
                            )
                        }
                    )
                    answer.update(channel="gallery", media=json.loads(data["media"]))
                    if (
                        data["kind"] == "post"
                        and "/status/" in data["url"]
                        and entry.url
                        and entry.url.split("?")[0].split("#")[0].rstrip("/").rsplit("/", 2)[-2]
                        in ("photo", "video")
                    ):
                        answer.update(notice="whole_post")
                    elif not sites.get(data["site"]).transport.cookies and json.loads(
                        data["media"]
                    ) == ["photo"]:
                        answer.update(notice="images_only")
                    key = digest(
                        {
                            k: v
                            for k, v in data.items()
                            if k not in ("account_id", "generation", "revision")
                        }
                    )
                    data.update(cooldown_key=data["site"])
                require(key not in seen, "duplicate")
                seen.add(key)
                require(getattr(cfg.channels, channel).enabled, "channel_disabled")
                check_disk(store, cfg, data["target"], channel=channel)
                reason = None
                if not file and data["auth"] == "cookie" and not data["revision"]:
                    reason = "credential_required"
                elif paused(db, channel):
                    reason = "system"
                status = "paused" if reason else "pending"
                if preview:
                    if data["kind"] == "account" and data["scope"]:
                        # A handle alone can belong to several histories or be reassigned.
                        matches = db.execute(
                            """SELECT checked FROM account_sources
                               WHERE handle=:handle AND scope=:scope AND target=:target
                               AND media=:media LIMIT 2""",
                            data,
                        ).fetchall()
                        if len(matches) == 1:
                            answer["last_success_until"] = matches[0]["checked"]
                    answer.update(status=status, reason=reason)
                    continue
                if data.get("account_id"):
                    require(
                        not db.execute(
                            """SELECT 1 FROM tasks WHERE account_id=? AND
                        status IN ('pending','running','cooling_down','paused')""",
                            (data["account_id"],),
                        ).fetchone(),
                        "account_busy",
                    )
                tid = uuid.uuid4().hex
                now = time.time()
                if not created:
                    db.execute("INSERT INTO batches(id,created) VALUES(?,?)", (batch, now))
                    created = True
                data.update(
                    id=tid,
                    batch_id=batch,
                    created=now,
                    updated=now,
                    request_key=entry.request_key,
                    fingerprint=fingerprint,
                    dedupe=key,
                    status=status,
                    reason=reason,
                )
                db.execute(
                    f"INSERT INTO tasks({','.join(data)}) VALUES({','.join('?' for _ in data)})",
                    tuple(data.values()),
                )
                if file:
                    links.insert(store, db, tid, entry, params)
                event(db, tid, reason or status)
                answer.update(status=status, reason=reason, task_id=tid, batch_id=batch)
            except (ValidationError, UnicodeError):
                answer.update(error="invalid_entry")
            except Fault as exc:
                answer.update(error=exc.code)
        if created:
            db.execute("UPDATE batches SET receipt=? WHERE id=?", (json.dumps(results), batch))
    ids = {r["batch_id"] for r in results if "batch_id" in r}
    return {
        "batch_id": batch if created else next(iter(ids)) if len(ids) == 1 else None,
        "results": results,
    }


def sync_controls(db):
    cfg = settings(db)
    for row in db.execute(
        f"""SELECT t.id,t.status,t.channel,t.reason,t.next_run,f.plaintext FROM tasks t
        LEFT JOIN file_transfers f ON f.task=t.id WHERE {CONTROLLED}"""
    ).fetchall():
        enabled = getattr(cfg.channels, row["channel"]).enabled
        blocked = paused(db, row["channel"])
        if not enabled:
            transition(db, row["id"], "paused", "channel_disabled")
        elif row["plaintext"] and not cfg.channels.files.allow_http:
            transition(db, row["id"], "paused", "http_disabled")
        elif blocked and row["status"] != "paused":
            transition(db, row["id"], "paused", "system")
        elif not blocked and row["status"] == "paused":
            transition(
                db,
                row["id"],
                "cooling_down" if row["next_run"] > time.time() else "pending",
            )


def action(store, db, tid, op):
    t = task_row(db, tid)
    state = t["status"]
    if op == "pause":
        require(
            state in ACTIVE or (state == "paused" and t["reason"] == "system"),
            "invalid_state",
            409,
        )
        transition(db, tid, "paused", "user")
    elif op == "cancel":
        require(state in (*ACTIVE, "paused"), "invalid_state", 409)
        transition(db, tid, "cancelled")
    else:
        require(
            (op == "retry" and state in ("failed", "cancelled", "cooling_down"))
            or (op == "resume" and state == "paused"),
            "invalid_state",
            409,
        )
        cfg = settings(db)
        require(getattr(cfg.channels, t["channel"]).enabled, "channel_disabled", 409)
        if t["channel"] == "files":
            f = db.execute("SELECT * FROM file_transfers WHERE task=?", (tid,)).fetchone()
            require(
                not f["plaintext"] or cfg.channels.files.allow_http,
                "http_disabled",
                409,
            )
            require(
                f["verification"] != "mismatch"
                and (not f["written"] or f["complete"] or f["resume_support"] == "supported"),
                "restart_required",
                409,
            )
        check_disk(store, cfg, t["target"], channel=t["channel"])
        if t["account_id"]:
            source = db.execute(
                "SELECT generation FROM account_sources WHERE id=?", (t["account_id"],)
            ).fetchone()
            require(source[0] == t["generation"], "source_reset", 409)
            require(
                not db.execute(
                    """SELECT 1 FROM tasks WHERE account_id=? AND id!=? AND
                status IN ('pending','running','cooling_down','paused')""",
                    (t["account_id"], tid),
                ).fetchone(),
                "account_busy",
                409,
            )
        if t["auth"] == "cookie":
            cred = credentials.get(db, t["site"])
            require(cred and not cred["invalid"], "credential_required", 409)
            require(
                not t["scope"]
                or t["scope"] == cred["scope"]
                or t["kind"] != "account"
                or (not t["account_id"] and t["pages"] == 0),
                "different_identity",
                409,
            )
            credentials.load(store, t["site"], cred["revision"])
            db.execute(
                "UPDATE tasks SET revision=?,scope=? WHERE id=?",
                (cred["revision"], cred["scope"], tid),
            )
        if op == "retry":
            db.execute("UPDATE tasks SET retries=0,next_run=0 WHERE id=?", (tid,))
            db.execute(
                "UPDATE task_items SET retries=0 WHERE task=? AND state='failed'",
                (tid,),
            )
        if paused(db, t["channel"]):
            transition(db, tid, "paused", "system")
        else:
            transition(
                db,
                tid,
                "cooling_down" if op != "retry" and t["next_run"] > time.time() else "pending",
            )
    return {"id": tid, "status": task_row(db, tid)["status"]}


def claim(store, channel="gallery", exclude=()):
    require(channel in ("gallery", "files"), "invalid_channel")
    with store.connection(True) as db:
        now = time.time()
        cfg = settings(db)
        cap = 1 if channel == "gallery" else cfg.channels.files.concurrency
        if (
            not getattr(cfg.channels, channel).enabled
            or paused(db, channel)
            or db.execute(
                "SELECT count(*) FROM tasks WHERE channel=? AND status='running'",
                (channel,),
            ).fetchone()[0]
            >= cap
        ):
            return
        for row in db.execute(
            """SELECT t.* FROM tasks t LEFT JOIN site_limits l ON l.site=t.cooldown_key
            WHERE t.channel=? AND t.status IN ('pending','cooling_down') AND t.next_run<=? AND coalesce(l.until,0)<=?
            ORDER BY t.rowid""",
            (channel, now, now),
        ).fetchall():
            tid = row["id"]
            if tid in exclude:
                continue
            try:
                check_disk(store, cfg, row["target"], channel=channel)
                if channel == "files":
                    f = db.execute(
                        "SELECT plaintext FROM file_transfers WHERE task=?", (tid,)
                    ).fetchone()
                    require(not f[0] or cfg.channels.files.allow_http, "http_disabled")
                if row["auth"] == "cookie":
                    cred = credentials.get(db, row["site"])
                    require(
                        cred and not cred["invalid"] and cred["revision"] == row["revision"],
                        "credential_required",
                    )
                if row["mode"] == "incremental" and row["start"] >= now:
                    raise Fault("clock_invalid")
            except Fault as exc:
                transition(db, tid, "paused", exc.code)
                continue
            attempt = uuid.uuid4().hex
            db.execute(
                """UPDATE tasks SET status='running',attempt=?,reason=NULL,next_run=0,
                phase=CASE WHEN channel='files' THEN 'connecting' WHEN scan_complete THEN 'downloading' ELSE 'scanning' END,updated=?,end=CASE WHEN kind='account' THEN coalesce(end,?) ELSE end END
                WHERE id=?""",
                (attempt, now, now, tid),
            )
            event(db, tid, "started")
            return tid, attempt


def failure(store, tid, attempt, error):
    with store.connection(True) as db:
        t = db.execute("SELECT * FROM tasks WHERE id=? AND attempt=?", (tid, attempt)).fetchone()
        if not t:
            return
        code = error.code
        if t["channel"] == "files":
            f = db.execute("SELECT * FROM file_transfers WHERE task=?", (tid,)).fetchone()
            if code == "restart_required":
                db.execute(
                    "UPDATE file_transfers SET resume_support='unsupported' WHERE task=?",
                    (tid,),
                )
            elif (
                code in ("network", "engine_interrupted")
                and f["written"]
                and not f["complete"]
                and f["resume_support"] != "supported"
            ):
                code = "restart_required"
        if code in ("network", "rate_limited", "engine_interrupted", "cursor_expired"):
            cfg = settings(db)
            until = time.time() + max(error.wait, cfg.cooldown_network_minutes * 60)
            db.execute(
                """INSERT INTO site_limits VALUES(?,?) ON CONFLICT(site)
                DO UPDATE SET until=max(until,excluded.until)""",
                (t["cooldown_key"], until),
            )
            if t["retries"] < cfg.max_auto_retries:
                db.execute(
                    "UPDATE tasks SET retries=retries+1,next_run=? WHERE id=?",
                    (until, tid),
                )
                transition(db, tid, "cooling_down", code)
                return
        if code in ("credential_invalid", "credential_unavailable") and t["auth"] == "cookie":
            db.execute(
                "UPDATE site_credentials SET invalid=1 WHERE site=? AND revision=?",
                (t["site"], t["revision"]),
            )
            hold_site(db, t["site"], code)
        elif code in (
            "quota_exceeded",
            "restart_required",
            "checksum_mismatch",
            "source_unavailable",
            "quota_unavailable",
            "low_space",
            "volume_unavailable",
            "unsafe_path",
            "check_publication",
            "source_changed",
            "different_identity",
        ):
            transition(db, tid, "paused", code)
        else:
            transition(db, tid, "failed", code)


def recover(store):
    with store.connection(True) as db:
        for row in db.execute("SELECT id FROM tasks WHERE status='running'").fetchall():
            transition(db, row["id"], "pending", "interrupted")
        sync_controls(db)
