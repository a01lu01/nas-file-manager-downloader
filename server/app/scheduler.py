"""Single-owner supervisor. A child inherits the instance lock, never credentials."""

import asyncio
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

from . import queue, storage
from .db import transition
from .models import Fault


def active(store, tid, attempt):
    with store.connection() as db:
        return (
            db.execute("SELECT 1 FROM tasks WHERE id=? AND attempt=?", (tid, attempt)).fetchone()
            is not None
        )


def startup(store):
    with store.connection() as db:
        tasks = db.execute("SELECT DISTINCT task FROM publications WHERE state='intent'").fetchall()
    for row in tasks:
        try:
            storage.reconcile(store, row[0])
        except (Fault, OSError):
            with store.connection(True) as db:
                transition(db, row[0], "paused", "check_publication")
    queue.recover(store)


async def supervise(store, lock, stop):
    while not stop.is_set():
        token = None
        try:
            token = await asyncio.to_thread(queue.claim, store)
            if token:
                await child(store, lock, stop, token)
        except (OSError, sqlite3.Error):
            await asyncio.sleep(1)
        finally:
            if token and not stop.is_set():
                try:
                    await asyncio.to_thread(
                        queue.failure, store, *token, Fault("engine_interrupted")
                    )
                except sqlite3.Error:
                    # Never leave a stale running marker after the database recovers.
                    while not stop.is_set():
                        await asyncio.sleep(2)
                        try:
                            await asyncio.to_thread(queue.recover, store)
                            break
                        except sqlite3.Error:
                            continue
        if not token:
            await asyncio.sleep(0.3)


async def child(store, lock, stop, token):
    with tempfile.TemporaryDirectory(prefix="nfm-worker-") as home:
        env = {
            "CONFIG_DIR": str(store.config),
            "DOWNLOAD_DIR": str(store.root),
            "HOME": home,
            "TMPDIR": home,
            "PYTHONDONTWRITEBYTECODE": "1",
            "PATH": os.defpath,
        }
        proc = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "server.app.worker",
            *token,
            cwd=Path(__file__).resolve().parents[2],
            env=env,
            pass_fds=(lock.fileno(),),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            while proc.returncode is None and not stop.is_set():
                if not await asyncio.to_thread(active, store, *token):
                    break
                await asyncio.sleep(0.2)
        finally:
            if proc.returncode is None:
                try:
                    proc.terminate()
                    await asyncio.wait_for(proc.wait(), 4)
                except TimeoutError:
                    proc.kill()
                except ProcessLookupError:
                    pass
            await proc.wait()
