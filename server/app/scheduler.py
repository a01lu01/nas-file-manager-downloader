"""Single-owner supervisor. A child inherits the instance lock, never credentials."""

import asyncio
import os
import socket
import sqlite3
import sys
import tempfile
from contextlib import closing
from pathlib import Path

from . import budget, direct, queue, storage
from .db import settings, transition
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
    with store.connection() as db:
        partial = db.execute("""SELECT f.* FROM file_transfers f JOIN tasks t ON t.id=f.task
            WHERE t.status NOT IN ('completed','cancelled') AND (f.written>0 OR f.complete=1)
              AND NOT EXISTS(SELECT 1 FROM publications WHERE task=f.task)""").fetchall()
    for f in partial:
        try:
            direct.reconcile_partial(store, f["task"], f)
        except (OSError, Fault):
            with store.connection(True) as db:
                transition(db, f["task"], "paused", "restart_required")
    queue.recover(store)


async def supervise(store, lock, stop):
    running = {}
    with closing(sqlite3.connect(store.db, timeout=0.2, isolation_level=None)) as db:
        broker = budget.Broker(store, db)
        try:
            while not stop.is_set():
                try:
                    cap = settings(db).channels.files.concurrency
                    for channel, slots in (("gallery", 1), ("files", cap)):
                        for _ in range(slots - sum(c == channel for c, _ in running.values())):
                            if stop.is_set():
                                break
                            token = await asyncio.to_thread(
                                queue.claim, store, channel, tuple(running)
                            )
                            if not token:
                                break
                            running[token[0]] = (
                                channel,
                                asyncio.create_task(
                                    supervised_child(store, lock, stop, token, channel, broker)
                                ),
                            )
                except (OSError, sqlite3.Error):
                    pass
                for tid, (channel, task) in list(running.items()):
                    if task.done():
                        await task
                        del running[tid]
                await asyncio.sleep(0.2)
        finally:
            stop.set()
            await asyncio.gather(*(task for _, task in running.values()), return_exceptions=True)
            if broker.timer:
                broker.timer.cancel()


async def supervised_child(store, lock, stop, token, channel, broker):
    try:
        await child(store, lock, stop, token, channel, broker)
    except (OSError, sqlite3.Error):
        pass
    finally:
        while not stop.is_set():
            try:
                # A stale exit can affect its own attempt only. Never reset sibling tasks.
                await asyncio.to_thread(queue.failure, store, *token, Fault("engine_interrupted"))
                break
            except sqlite3.Error:
                await asyncio.sleep(1)


async def child(store, lock, stop, token, channel="gallery", broker=None):
    if broker is None:
        with closing(sqlite3.connect(store.db, isolation_level=None)) as db:
            return await child(store, lock, stop, token, channel, budget.Broker(store, db))
    server, client = socket.socketpair()
    with client:
        stream = asyncio.create_task(broker.serve(server, token, channel))
        try:
            await run_process(store, lock, stop, token, client)
        finally:
            stream.cancel()
            await asyncio.gather(stream, return_exceptions=True)
            broker.reserved.pop(token, None)


async def run_process(store, lock, stop, token, client):
    with tempfile.TemporaryDirectory(prefix="nfm-worker-") as home:
        env = {
            "CONFIG_DIR": str(store.config),
            "DOWNLOAD_DIR": str(store.root),
            "NFM_BUDGET_FD": str(client.fileno()),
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
            pass_fds=(lock.fileno(), client.fileno()),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        client.close()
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
