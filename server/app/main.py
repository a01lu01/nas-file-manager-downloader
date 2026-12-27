"""HTTP API for the standalone, single-administrator NAS service."""

import asyncio
import hashlib
import json
import os
import secrets
import shutil
import time
from collections import deque
from contextlib import asynccontextmanager
from importlib.metadata import version
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import Field

from . import credentials, links, queue, scheduler, sites, storage, web
from .db import Store, settings, task_row
from .models import Fault, Model, Settings, digest, require
from .sites import SiteKey

VERSION = "0.2.0-dev"
ENGINE_VERSION = version("gallery-dl")
STATUSES = (*queue.ACTIVE, "paused", *queue.TERMINAL)
SESSION = "nfm_session"
TTL = 12 * 3600
PUBLIC = {"/api/health", "/api/auth/status", "/api/auth/login"}
Action = Literal["pause", "resume", "cancel", "retry"]


class Login(Model):
    password: str = Field(max_length=4096)


class Control(Model):
    scope: Literal["global", "gallery", "files"]
    paused: bool


class Bulk(Model):
    action: Action
    ids: list[str] = Field(min_length=1, max_length=100)
    confirm_count: int = Field(ge=1, le=100)


class ResumeWaiting(Model):
    token: str = Field(min_length=64, max_length=64)
    ids: list[str] = Field(min_length=1, max_length=100)


WAITING_AUTH = """status='paused' AND reason IN
    ('credential_required','credential_invalid','credential_changed','credential_unavailable')"""


def waiting_snapshot(db, site):
    cred = credentials.get(db, site)
    require(cred and not cred["invalid"], "credential_required", 409)
    ids = [
        row[0]
        for row in db.execute(
            f"SELECT id FROM tasks WHERE site=? AND auth='cookie' AND {WAITING_AUTH} ORDER BY id",
            (site,),
        )
    ]
    return {"ids": ids, "token": digest([site, cred["revision"], ids])}


class RestartFile(Model):
    confirm: bool
    file_revision: int = Field(ge=0)
    url: str | None = Field(None, max_length=8192)


class UpdateSettings(Settings):
    revision: int | None = Field(None, ge=0)
    confirmations: dict[Literal["gallery", "files"], str] = Field(default_factory=dict)


class Reset(Model):
    confirm: Literal[True]


def rows(body):
    return body["items"] if set(body) == {"items"} and isinstance(body["items"], list) else [body]


def task_view(db, t):
    result = {
        key: t[key]
        for key in (
            "id",
            "batch_id",
            "created",
            "updated",
            "site",
            "url",
            "kind",
            "handle",
            "mode",
            "start",
            "end",
            "auth",
            "account_id",
            "target",
            "output",
            "status",
            "phase",
            "reason",
            "retries",
            "next_run",
            "pages",
            "expected_items",
            "speed",
            "received",
        )
    }
    result.update(channel=t["channel"], engine=t["engine"])
    if t["channel"] == "files":
        for name in (
            "site",
            "url",
            "handle",
            "mode",
            "start",
            "end",
            "auth",
            "account_id",
            "output",
            "pages",
            "expected_items",
        ):
            result.pop(name)
        result.update(links.view(db, t["id"]))
    else:
        result.update(
            media=json.loads(t["media"]),
            scan_complete=bool(t["scan_complete"]),
            excluded=json.loads(t["excluded"]),
        )
    result["counts"] = {
        r[0]: r[1]
        for r in db.execute(
            "SELECT state,count(*) FROM task_items WHERE task=? GROUP BY state",
            (t["id"],),
        )
    }
    if t["channel"] == "gallery":
        result["discovered_items"] = sum(result["counts"].values())
    result["paths"] = [
        r[0]
        for r in db.execute(
            "SELECT path FROM publications WHERE task=? AND state='done' ORDER BY rowid",
            (t["id"],),
        )
    ]
    return result


def system(db, store):
    cfg = settings(db)
    flags = db.execute("SELECT * FROM settings").fetchone()
    try:
        free = shutil.disk_usage(storage.safe(store, ".")).free
    except (Fault, OSError):
        free = None
    speed = db.execute(
        "SELECT coalesce(sum(speed),0) FROM tasks WHERE status='running'"
    ).fetchone()[0]
    channels = {}
    for key, c in cfg.channels.model_dump().items():
        count, rate = db.execute(
            "SELECT count(*),coalesce(sum(speed),0) FROM tasks WHERE channel=? AND status='running'",
            (key,),
        ).fetchone()
        available = key in ("gallery", "files")
        channels[key] = {
            **c,
            "available": available,
            "paused": bool(flags[key + "_pause"]) if available else False,
            "effective_limit_bps": cfg.limit_for(key) if available else 0,
            "bytes_per_second": rate,
            "running": count,
            "concurrency": cfg.channels.files.concurrency
            if key == "files"
            else int(key == "gallery"),
        }
    return {
        "version": VERSION,
        "engine_versions": {
            "gallery-dl": ENGINE_VERSION,
            "http-stream": version("requests"),
        },
        "sites": [site.metadata() for site in sites.REGISTRY.values()],
        "site_counts": dict(
            db.execute("SELECT site,count(*) FROM tasks WHERE channel='gallery' GROUP BY site")
        ),
        "channels": channels,
        "paused": bool(flags["global_pause"]),
        "free_bytes": free,
        "download_limit_bps": cfg.download_limit_bps,
        "bytes_per_second": speed,
        "cooldowns": dict(
            db.execute("SELECT site,until FROM site_limits WHERE until>?", (time.time(),))
        ),
    }


def create_app(store=None, run_scheduler=True, *, web_dist=web.DIST):
    store = store or Store()
    sessions = {}
    failures = deque(maxlen=10)
    secure = os.getenv("COOKIE_SECURE", "true").lower() != "false"
    origin = os.getenv("WEB_ORIGIN", "").rstrip("/")

    @asynccontextmanager
    async def lifespan(app):
        file = os.getenv("WEB_PASSWORD_FILE")
        require(file and Path(file).is_file(), "missing_password")
        value = Path(file).read_bytes().rstrip(b"\r\n")
        require(value.strip() and len(value) <= 4096, "missing_password")
        app.state.password = hashlib.sha256(value).digest()
        del value
        with store.owner() as lock:
            await asyncio.to_thread(scheduler.startup, store)
            stop = asyncio.Event()
            loop = (
                asyncio.create_task(scheduler.supervise(store, lock, stop))
                if run_scheduler
                else None
            )
            try:
                yield
            finally:
                stop.set()
                if loop:
                    await loop
                sessions.clear()

    app = FastAPI(
        version=VERSION,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )

    @app.middleware("http")
    async def security(request: Request, call_next):
        path = request.scope["path"]
        if not web.is_api(path):
            response = await call_next(request)
            response.headers["Cache-Control"] = "no-cache"
            response.headers["X-Content-Type-Options"] = "nosniff"
            return response
        logged_in = sessions.get(request.cookies.get(SESSION), 0) > time.monotonic()
        request.state.logged_in = logged_in
        if path not in PUBLIC and not logged_in:
            return JSONResponse({"error": "unauthorized"}, 401)
        if request.method not in ("GET", "HEAD"):
            actual = request.headers.get("origin")
            expected = origin or f"{request.url.scheme}://{request.headers.get('host', '')}"
            if request.headers.get("x-nfm-request") != "1" or (actual and actual != expected):
                return JSONResponse({"error": "invalid_origin"}, 403)
            if (
                request.headers.get("transfer-encoding")
                or int(request.headers.get("content-length", 0)) > 1024 * 1024
            ):
                return JSONResponse({"error": "body_too_large"}, 413)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.exception_handler(Fault)
    async def known(request, exc):
        return JSONResponse({"error": exc.code}, exc.status)

    @app.exception_handler(RequestValidationError)
    async def invalid(request, exc):
        return JSONResponse({"error": "invalid_request"}, 422)

    @app.get("/api/health")
    def health():
        return {"status": "ok"}

    @app.get("/api/auth/status")
    async def status(request: Request):
        return {"authenticated": request.state.logged_in, "version": VERSION}

    @app.post("/api/auth/login")
    async def login(body: Login, response: Response, request: Request):
        now = time.monotonic()
        while failures and failures[0] < now - 60:
            failures.popleft()
        require(len(failures) < 10, "too_many_attempts", 429)
        if not secrets.compare_digest(
            hashlib.sha256(body.password.encode()).digest(), app.state.password
        ):
            failures.append(now)
            raise Fault("unauthorized", 401)
        sessions.pop(request.cookies.get(SESSION), None)
        while sessions and (len(sessions) >= 32 or next(iter(sessions.values())) <= now):
            sessions.pop(next(iter(sessions)))
        token = secrets.token_urlsafe(32)
        sessions[token] = now + TTL
        response.set_cookie(
            SESSION,
            token,
            max_age=TTL,
            httponly=True,
            samesite="lax",
            secure=secure,
            path="/api",
        )
        return {"authenticated": True}

    @app.post("/api/auth/logout")
    async def logout(request: Request, response: Response):
        sessions.pop(request.cookies.get(SESSION), None)
        response.delete_cookie(SESSION, path="/api", secure=secure, httponly=True)
        return {"authenticated": False}

    @app.get("/api/settings")
    def read_settings():
        with store.connection() as db:
            return {
                **settings(db).model_dump(),
                "revision": db.execute("SELECT revision FROM settings").fetchone()[0],
            }

    @app.get("/api/settings/channel-impact")
    def channel_impact():
        with store.connection() as db:
            return queue.impact(db)

    @app.get("/api/settings/gallery-impact")
    def gallery_impact():
        with store.connection() as db:
            return {"count": queue.gallery_impact(db)}

    @app.put("/api/settings")
    def write_settings(body: UpdateSettings, confirm_count: int | None = Query(None, ge=0)):
        with store.connection(True) as db:
            prev = settings(db)
            snapshot = queue.impact(db)
            modern = body.revision is not None
            if modern:
                require(body.revision == snapshot["revision"], "settings_changed", 409)
            cfg = Settings.model_validate(body.model_dump(exclude={"revision", "confirmations"}))
            supplied = body.channels.files.model_dump(exclude_unset=True)
            # The old client serializes a disabled placeholder even though it cannot edit files.
            if (
                not modern
                and not supplied.get("enabled")
                and not supplied.keys() - {"enabled", "download_limit_bps"}
            ):
                supplied = {}
            cfg.channels.files = prev.channels.files.model_copy(update=supplied)
            for key, root, sub in (
                ("gallery", "galleries", cfg.default_target_subdir),
                ("files", "files", cfg.channels.files.default_target_subdir),
            ):
                if sub:
                    target = storage.safe(store, Path(root) / sub)
                    require(not target.exists() or target.is_dir(), "invalid_directory")
                    if key == "files":
                        for part in sub.split("/"):
                            links.safe_name(part)
                if getattr(prev.channels, key).enabled and not getattr(cfg.channels, key).enabled:
                    info = snapshot["channels"][key]
                    if not modern and key == "gallery":
                        require(
                            info["count"] == (confirm_count or 0),
                            "confirm_affected_tasks",
                            409,
                        )
                    else:
                        require(
                            modern and body.confirmations.get(key) == info["token"],
                            "confirm_affected_tasks",
                            409,
                        )
            db.execute(
                "UPDATE settings SET config=?,revision=revision+1",
                (cfg.model_dump_json(),),
            )
            queue.sync_controls(db)
            return {**cfg.model_dump(), "revision": snapshot["revision"] + 1}

    @app.get("/api/system/status")
    def state():
        with store.connection() as db:
            return system(db, store)

    @app.post("/api/system/pause")
    def pause(body: Control):
        with store.connection(True) as db:
            db.execute(f"UPDATE settings SET {body.scope}_pause=?", (body.paused,))
            queue.sync_controls(db)
            return system(db, store)

    @app.post("/api/resolve")
    def resolve(body: dict):
        return queue.submit(store, rows(body), True)

    @app.post("/api/tasks")
    def enqueue(body: dict):
        return queue.submit(store, rows(body))

    @app.get("/api/tasks")
    def tasks(
        batch_id: str | None = None,
        account_id: int | None = None,
        site: SiteKey | None = None,
        status: str | None = None,
        keyword: str = "",
        channel: Literal["gallery", "files", "all"] = "gallery",
        engine: Literal["gallery-dl", "http-stream"] | None = None,
        since: float | None = None,
        until: float | None = None,
        offset: int = Query(0, ge=0),
        limit: int = Query(50, ge=1, le=100),
    ):
        clauses = ["1"]
        params = []
        if status is not None:
            selected = {value.strip() for value in status.split(",")}
            require(selected.issubset(STATUSES), "invalid_status", 422)
            clauses.append("status IN (" + ",".join("?" for _ in selected) + ")")
            params.extend(sorted(selected))
        for column, value in (
            ("channel=?", channel if channel != "all" else None),
            ("engine=?", engine),
            ("batch_id=?", batch_id),
            ("account_id=?", account_id),
            ("site=?", site),
            ("created>=?", since),
            ("created<?", until),
            (
                "instr(lower(url || ' ' || coalesce((SELECT filename FROM file_transfers WHERE task=tasks.id),'')),lower(?))>0",
                keyword,
            ),
        ):
            if value is not None:
                clauses.append(column)
                params.append(value)
        sql = " FROM tasks WHERE " + " AND ".join(clauses)
        with store.connection() as db:
            total = db.execute("SELECT count(*)" + sql, params).fetchone()[0]
            items = db.execute(
                "SELECT *" + sql + " ORDER BY rowid DESC LIMIT ? OFFSET ?",
                (*params, limit, offset),
            )
            # Badges describe the whole queue, independent of the page and filters.
            counts = dict.fromkeys(STATUSES, 0)
            counts.update(db.execute("SELECT status,count(*) FROM tasks GROUP BY status"))
            return {
                "total": total,
                "status_counts": counts,
                "channel_status_counts": {
                    c: {
                        **dict.fromkeys(STATUSES, 0),
                        **dict(
                            db.execute(
                                "SELECT status,count(*) FROM tasks WHERE channel=? GROUP BY status",
                                (c,),
                            )
                        ),
                    }
                    for c in ("gallery", "files")
                },
                "items": [task_view(db, t) for t in items],
            }

    @app.get("/api/tasks/{tid}")
    def detail(tid: str, offset: int = Query(0, ge=0), limit: int = Query(100, ge=1, le=500)):
        with store.connection() as db:
            result = task_view(db, task_row(db, tid))
            result["items"] = [
                dict(r)
                for r in db.execute(
                    """SELECT item,ordinal,kind,published,state,size,name,error,page,retries
                FROM task_items WHERE task=? ORDER BY rowid LIMIT ? OFFSET ?""",
                    (tid, limit, offset),
                )
            ]
            return result

    @app.get("/api/tasks/{tid}/logs")
    def logs(
        tid: str,
        offset: int = Query(0, ge=0),
        tail: int | None = Query(None, ge=1, le=500),
    ):
        with store.connection() as db:
            task_row(db, tid)
            order = "DESC" if tail else "ASC"
            events = [
                dict(r)
                for r in db.execute(
                    f"""SELECT id,at,code,item FROM task_events WHERE task=?
                       ORDER BY id {order} LIMIT ? OFFSET ?""",
                    (tid, tail or 100, offset),
                )
            ]
            return events[::-1] if tail else events

    @app.post("/api/tasks/batch")
    def batch(body: Bulk):
        require(
            body.confirm_count == len(set(body.ids)) == len(body.ids),
            "confirm_affected_tasks",
            409,
        )
        results = []
        with store.connection(True) as db:
            for tid in body.ids:
                try:
                    results.append(queue.action(store, db, tid, body.action))
                except Fault as exc:
                    results.append({"id": tid, "error": exc.code})
        return {"results": results}

    @app.post("/api/tasks/{tid}/restart-file")
    def restart(tid: str, body: RestartFile):
        return links.restart(store, tid, body)

    @app.post("/api/tasks/{tid}/{op}")
    def action(tid: str, op: Action):
        with store.connection(True) as db:
            return queue.action(store, db, tid, op)

    @app.delete("/api/tasks/{tid}")
    def forget(tid: str):
        with store.connection(True) as db:
            t = task_row(db, tid)
            require(t["status"] in queue.TERMINAL, "invalid_state", 409)
            require(
                not db.execute(
                    "SELECT 1 FROM publications WHERE task=? AND state='intent'", (tid,)
                ).fetchone(),
                "check_publication",
                409,
            )
            staging = storage.safe(store, Path(".staging") / tid)
            if staging.exists():
                shutil.rmtree(staging)
            source = db.execute("SELECT source FROM file_transfers WHERE task=?", (tid,)).fetchone()
            db.execute("DELETE FROM tasks WHERE id=?", (tid,))
            db.execute(
                "DELETE FROM batches WHERE id=? AND NOT EXISTS (SELECT 1 FROM tasks WHERE batch_id=?)",
                (t["batch_id"], t["batch_id"]),
            )
        if source and source[0]:
            (store.sources / source[0]).unlink(missing_ok=True)
        return {"deleted": True}

    @app.get("/api/gallery/accounts")
    def accounts():
        with store.connection() as db:
            # Keep the last scan visible while the next task is only queued. Prioritize
            # the active task over older failures, which cannot be retried concurrently.
            records = db.execute("""
                WITH unfinished AS (
                    SELECT id, account_id, generation,
                           count(*) OVER source AS remaining,
                           row_number() OVER (source ORDER BY status='failed', rowid DESC) AS priority
                    FROM tasks
                    WHERE account_id IS NOT NULL AND status NOT IN ('completed','cancelled')
                    WINDOW source AS (PARTITION BY account_id,generation)
                )
                SELECT a.id,a.handle,a.author,a.target,a.dir_name,a.media,a.checked AS last_success_until,
                       coalesce(u.remaining,0) AS unfinished, u.id AS unfinished_task_id,
                       count(*) FILTER (WHERE i.state='published') AS saved,
                       count(*) FILTER (WHERE i.state='skipped') AS existing,
                       count(*) FILTER (WHERE i.state='failed') AS failed
                FROM account_sources a
                LEFT JOIN unfinished u ON u.account_id=a.id AND u.generation=a.generation
                    AND u.priority=1
                LEFT JOIN task_items i ON i.task=(
                    SELECT t.id FROM tasks t WHERE t.account_id=a.id AND t.generation=a.generation
                        AND t.phase!='queued' ORDER BY t.rowid DESC LIMIT 1
                )
                GROUP BY a.id ORDER BY a.handle,a.id
            """)
            result = []
            for record in records:
                entry = dict(record)
                entry["media"] = json.loads(entry["media"])
                entry["latest_counts"] = {
                    key: entry.pop(key) for key in ("saved", "existing", "failed")
                }
                result.append(entry)
            return result

    @app.post("/api/gallery/accounts/{aid}/reset")
    def reset(aid: int, body: Reset):
        with store.connection(True) as db:
            require(
                not db.execute(
                    """SELECT 1 FROM tasks WHERE account_id=? AND
                status IN ('running','pending','paused','cooling_down')""",
                    (aid,),
                ).fetchone(),
                "account_busy",
                409,
            )
            require(
                db.execute(
                    "UPDATE account_sources SET checked=NULL,generation=generation+1 WHERE id=?",
                    (aid,),
                ).rowcount,
                "account_not_found",
                404,
            )
        return {"reset": True}

    @app.get("/api/cookies")
    def cookies():
        with store.connection() as db:
            return [
                dict(r)
                for r in db.execute(f"""
                    SELECT c.site,c.entries,c.updated,c.invalid,c.earliest_expiry,c.last_verified,
                           count(t.id) AS affected,
                           count(t.id) FILTER (WHERE {WAITING_AUTH}) AS waiting_auth
                    FROM site_credentials c
                    LEFT JOIN tasks t ON t.site=c.site AND t.auth='cookie'
                        AND t.status IN ('running','pending','paused','cooling_down')
                    GROUP BY c.site ORDER BY c.site
                """)
            ]

    @app.get("/api/cookies/{site}/waiting")
    def waiting(site: SiteKey):
        with store.connection() as db:
            return waiting_snapshot(db, site)

    @app.post("/api/cookies/{site}/resume")
    def resume_waiting(site: SiteKey, body: ResumeWaiting):
        # Under the writer lock, match both the exact waiting set and the credential
        # revision. Never resume a task that was manually paused after confirmation.
        with store.connection(True) as db:
            snapshot = waiting_snapshot(db, site)
            require(
                body.token == snapshot["token"]
                and len(set(body.ids)) == len(body.ids)
                and set(body.ids).issubset(snapshot["ids"]),
                "confirm_affected_tasks",
                409,
            )
            results = []
            for tid in body.ids:
                try:
                    results.append(queue.action(store, db, tid, "resume"))
                except Fault as exc:
                    results.append({"id": tid, "error": exc.code})
            return {"results": results, "token": waiting_snapshot(db, site)["token"]}

    @app.post("/api/cookies/import")
    async def upload(request: Request, site: SiteKey, confirm_count: int | None = None):
        if request.headers.get("content-type", "").startswith("multipart/form-data"):
            async with request.form(max_files=1, max_fields=1) as form:
                f = form.get("file")
                require(hasattr(f, "read"), "invalid_cookie_file")
                raw = await f.read(credentials.MAX_SIZE + 1)
        else:
            raw = await request.body()
        return await asyncio.to_thread(credentials.replace, store, site, raw, confirm_count)

    @app.post("/api/cookies/{site}/check")
    def check(site: SiteKey):
        with store.connection() as db:
            cred = credentials.get(db, site)
            require(cred, "no_credential", 404)
            return {
                "valid_entries": len(credentials.load(store, site, cred["revision"])),
                "invalid": bool(cred["invalid"]),
                "local_only": True,
            }

    @app.delete("/api/cookies/{site}")
    def remove(site: SiteKey, confirm_count: int):
        return credentials.replace(store, site, None, confirm_count)

    web.mount_web(app, web_dist)
    return app


app = create_app()
