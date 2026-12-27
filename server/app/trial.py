"""Opt-in, one-shot public gallery acceptance test. Always creates a new isolated store."""

import argparse
import json
import logging
import os
import sys
import tempfile
from pathlib import Path

from gallery_dl import config

from . import candidates, engine, queue, sites
from .db import Store, settings, task_row
from .models import Fault, require
from .worker import execute


def trial(parent, url, output):
    require(parent.is_dir() and parent.resolve() == parent, "unsafe_path")
    require("?" not in url and "#" not in url, "unsupported_url")
    registry = sites.REGISTRY
    try:
        sites.REGISTRY = sites.registry(*candidates.CANDIDATES)
        site, kind, _, _ = sites.identify(url)
        root = Path(tempfile.mkdtemp(prefix="nfm-trial-", dir=parent))
        store = Store(root / "config", root / "downloads")
        store.config.mkdir(mode=0o700)
        store.root.mkdir(mode=0o700)
        with store.owner():
            with store.connection(True) as db:
                cfg = settings(db)
                cfg.channels.gallery.enabled = True
                cfg.max_auto_retries = 0
                db.execute("UPDATE settings SET config=?", (cfg.model_dump_json(),))
            result = queue.submit(
                store,
                [{"url": url, "request_key": "trial", "auth": "public", "output_format": output}],
            )["results"][0]
            require("task_id" in result, result.get("error", "invalid_entry"))
            token = queue.claim(store)
            require(token, "not_ready")
            execute(store, *token)
            with store.connection() as db:
                t = task_row(db, token[0])
                return {
                    "sample": root.name,
                    "site": site.key,
                    "kind": kind,
                    "format": output,
                    "status": t["status"],
                    "reason": t["reason"],
                    "expected_items": t["expected_items"],
                    "excluded": json.loads(t["excluded"]),
                    "published": db.execute(
                        "SELECT count(*) FROM task_items WHERE state='published'"
                    ).fetchone()[0],
                }
    finally:
        sites.REGISTRY = registry


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Read one authorized public gallery URL from stdin. No credentials."
    )
    parser.add_argument(
        "parent", type=Path, help="Existing private directory, separate from the service volumes"
    )
    parser.add_argument("--output", choices=("folder", "zip", "cbz"), default="folder")
    args = parser.parse_args()
    os.umask(0o077)
    logging.basicConfig(handlers=[logging.NullHandler()])
    config.set(("cache",), "file", ":memory:")
    sys.addaudithook(engine.public_sockets)
    try:
        result = trial(args.parent.resolve(), sys.stdin.readline(8193).strip(), args.output)
    except (Fault, OSError) as error:
        result = {
            "status": "failed",
            "reason": error.code if isinstance(error, Fault) else "volume_unavailable",
        }
    print(json.dumps(result, ensure_ascii=False))
    sys.exit(0 if result["status"] == "completed" else 1)
