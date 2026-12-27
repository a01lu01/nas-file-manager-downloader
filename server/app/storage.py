"""Same-volume staging and journaled, no-clobber publication."""

import ctypes
import errno
import json
import os
import re
import shutil
import sys
import zipfile
from pathlib import Path

from PIL import Image

from .db import event, settings
from .extractors import numeric
from .integrity import sha256_file
from .models import Fault, require


def safe(store, relative, mkdir=False):
    root = store.root
    path = root / relative
    try:
        require(root.is_dir() and root.resolve() == root, "volume_unavailable")
        require(path.is_relative_to(root) and ".." not in path.parts, "unsafe_path")
        current = root
        for name in path.relative_to(root).parts:
            current = current / name
            require(not current.is_symlink(), "unsafe_path")
            if mkdir:
                current.mkdir(exist_ok=True, mode=0o700 if ".staging" in current.parts else 0o755)
            if current.exists():
                require(current.stat().st_dev == root.stat().st_dev, "unsafe_path")
        return path
    except OSError as exc:
        raise Fault("low_space" if exc.errno == errno.ENOSPC else "volume_unavailable") from None


def check_disk(store, cfg, target="", needed=0, channel="gallery"):
    dest = safe(store, Path("files" if channel == "files" else "galleries") / target)
    require(not dest.exists() or dest.is_dir(), "invalid_directory")
    safe(store, ".staging")
    try:
        free = shutil.disk_usage(store.root).free
    except OSError:
        raise Fault("volume_unavailable") from None
    require(free >= cfg.min_free_bytes + needed, "low_space")
    return free


def intact(path, size, checksum):
    return (
        not path.is_symlink()
        and path.is_file()
        and size >= 0
        and path.stat().st_size == size
        and sha256_file(path) == checksum
    )


def check_media(path, kind):
    if kind == "photo":
        try:
            with Image.open(path) as image:
                suffix = {
                    "JPEG": "jpg",
                    "PNG": "png",
                    "WEBP": "webp",
                    "GIF": "gif",
                    "AVIF": "avif",
                }.get(image.format)
                require(suffix, "unsupported_image")
                image.verify()
            with Image.open(path) as image:
                image.load()
            return suffix
        except (ValueError, OSError, SyntaxError, Image.DecompressionBombError):
            raise Fault("invalid_image") from None
    # Verify top-level ISO BMFF boundaries; do not claim codec validation.
    boxes = set()
    size = path.stat().st_size
    with path.open("rb") as f:
        while f.tell() < size:
            start = f.tell()
            header = f.read(8)
            require(len(header) == 8, "invalid_mp4")
            length = int.from_bytes(header[:4])
            if length == 1:
                length = int.from_bytes(f.read(8))
            elif length == 0:
                length = size - start
            require(f.tell() - start <= length <= size - start, "invalid_mp4")
            if length > f.tell() - start:
                boxes.add(header[4:])
            f.seek(start + length)
    require({b"ftyp", b"mdat", b"moov"} <= boxes, "invalid_mp4")
    return "mp4"


def rename_exclusive(source, dest):
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin":
        rc = libc.renamex_np(os.fsencode(source), os.fsencode(dest), 4)
    elif sys.platform == "linux" and hasattr(libc, "renameat2"):
        rc = libc.renameat2(-100, os.fsencode(source), -100, os.fsencode(dest), 1)
    else:
        raise Fault("volume_unavailable")
    if rc:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    for directory in (dest.parent, source.parent):
        fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def stage(store, tid, part):
    return safe(store, Path(".staging") / tid / part, True)


def artifact(store, tid, part, output):
    return safe(
        store,
        Path(".staging") / tid / (part if output == "folder" else part + "." + output),
    )


def pack(job, folder, path, items):
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_STORED) as archive:
        for row in items:
            with job.tx(False) as db:
                check_disk(job.store, settings(db), job.task["target"], row["size"])
            archive.write(folder / row["name"], row["name"])
    with zipfile.ZipFile(path) as archive:
        require(
            archive.namelist() == [r["name"] for r in items] and archive.testzip() is None,
            "corrupt_archive",
        )
    with path.open("rb") as file:
        os.fsync(file.fileno())


def bind_directory(db, task, author):
    """One physical directory per target and stable author, across scopes and filters."""
    target = task["target"]
    bound = db.execute(
        "SELECT dir_name FROM account_sources WHERE author=? AND target=? AND dir_name IS NOT NULL LIMIT 1",
        (author, target),
    ).fetchone()
    if bound:
        name = bound["dir_name"]
    else:
        name = task["handle"]
        require(re.fullmatch(r"[A-Za-z0-9_-]{1,60}", name), "invalid_identifier")
        # Also reserve legacy numeric roots. Account handles can themselves be numbers.
        taken = db.execute(
            """SELECT 1 FROM account_sources WHERE target=? AND author<>?
               AND (dir_name=? COLLATE NOCASE OR author=?) LIMIT 1""",
            (target, author, name, name),
        ).fetchone()
        if taken:
            name = f"{name} ({author})"
    db.execute(
        "UPDATE account_sources SET dir_name=? WHERE target=? AND author=? AND dir_name IS NULL",
        (name, target, author),
    )
    return name


def matches(path, manifest):
    if not path.exists() or path.stat().st_ino != manifest["inode"]:
        return False
    if "stage_part" in manifest:
        (row,) = manifest["files"]
        return intact(path, row["size"], row["hash"])
    if "archive" in manifest:
        return intact(path, *manifest["archive"])
    return (
        path.is_dir()
        and len(list(path.iterdir())) == len(manifest["files"])
        and all(intact(path / r["name"], r["size"], r["hash"]) for r in manifest["files"])
    )


def confirm(db, task, part, relative, manifest):
    if task["kind"] == "file":
        db.execute(
            "UPDATE file_transfers SET filename=? WHERE task=?",
            (Path(relative).name, task["id"]),
        )
    for row in manifest["files"]:
        single = "stage_part" in manifest
        db.execute(
            "UPDATE task_items SET state='published',name=? WHERE task=? AND item=?",
            (Path(relative).name if single else row["name"], task["id"], row["item"]),
        )
        if task["kind"] == "account":
            db.execute(
                """INSERT OR REPLACE INTO saved_media VALUES(?,?,?,?,?,?)""",
                (
                    task["target"],
                    manifest["author"],
                    row["item"],
                    relative if single else str(Path(relative) / row["name"]),
                    row["hash"],
                    row["size"],
                ),
            )
    db.execute(
        "UPDATE publications SET state='done' WHERE task=? AND part=?",
        (task["id"], part),
    )
    event(db, task["id"], "published", part)


def reconcile(store, tid):
    """No other worker may own this task when called."""
    with store.connection() as db:
        task = db.execute("SELECT * FROM tasks WHERE id=?", (tid,)).fetchone()
        rows = db.execute(
            "SELECT * FROM publications WHERE task=? AND state='intent'", (tid,)
        ).fetchall()
    for row in rows:
        dest = safe(store, row["path"])
        manifest = json.loads(row["manifest"])
        if "stage_part" in manifest:
            staged = artifact(store, tid, manifest["stage_part"], "folder")
            source = safe(store, staged / manifest["files"][0]["name"])
        else:
            # Includes 0.1.1 account publications, which moved a whole post directory.
            source = artifact(store, tid, row["part"], task["output"])
        if source.exists() and source.stat().st_ino == manifest["inode"]:
            # Rename did not happen. A competing file is never ours.
            with store.connection(True) as db:
                db.execute(
                    "DELETE FROM publications WHERE task=? AND part=? AND state='intent'",
                    (tid, row["part"]),
                )
        else:
            require(matches(dest, manifest), "check_publication")
            with store.connection(True) as db:
                confirm(db, task, row["part"], row["path"], manifest)


def publish_media(job, item, part):
    """Move one verified file, leaving other staged files (including legacy posts) alone."""
    task = job.task
    with job.tx(False) as db:
        row = db.execute(
            """SELECT item,name,size,hash FROM task_items
               WHERE task=? AND part=? AND item=? AND state='verified'""",
            (job.tid, part, item.key),
        ).fetchone()
    require(row, "check_publication")
    source = safe(job.store, artifact(job.store, job.tid, part, "folder") / row["name"])
    require(intact(source, row["size"], row["hash"]), "source_changed")
    parent = safe(
        job.store,
        Path("galleries") / task["target"] / task["site"] / job.dir_name,
        True,
    )
    media_id = numeric(item.key.removeprefix(part + "_"))
    name = f"{item.day}_{part}_{item.ordinal:02d}_{media_id}"
    manifest = {"files": [dict(row)], "author": job.author, "stage_part": part}
    # Keep a distinct journal key from both old per-post entries and other files in the post.
    publish_exclusive(job, "media:" + item.key, source, parent, name, source.suffix, manifest)


def publish(job, part, title):
    task = job.task
    tid = task["id"]
    output = task["output"]
    store = job.store
    with job.tx() as db:
        items = [
            dict(r)
            for r in db.execute(
                """SELECT item,name,size,hash FROM task_items
          WHERE task=? AND part=? AND state='verified' ORDER BY ordinal""",
                (tid, part),
            )
        ]
        if not items:
            return
        check_disk(
            store,
            settings(db),
            task["target"],
            sum(r["size"] for r in items) if output != "folder" else 0,
        )
    folder = stage(store, tid, part)
    require(
        {p.name for p in folder.iterdir()} == {r["name"] for r in items},
        "source_changed",
    )
    for row in items:
        require(intact(folder / row["name"], row["size"], row["hash"]), "source_changed")
    base = Path("galleries") / task["target"] / task["site"]
    parent = safe(store, base, True)
    name = re.sub(r"[^\w .-]", "_", title)[:60].strip(" .") or "gallery"
    source = artifact(store, tid, part, output)
    suffix = ""
    manifest = {"files": items, "author": None}
    if output != "folder":
        job.phase("packing")
        job.budget.reserve(sum(r["size"] + 512 for r in items) + 128)
        pack(job, folder, source, items)
        job.budget.reserve(0)
        manifest["archive"] = [source.stat().st_size, sha256_file(source)]
        suffix = "." + output
    publish_exclusive(job, part, source, parent, name, suffix, manifest)


def publish_exclusive(job, part, source, parent, name, suffix, manifest):
    store, task, tid = job.store, job.task, job.tid
    manifest["inode"] = source.stat().st_ino
    job.phase("publishing")
    if source.is_dir():
        fd = os.open(source, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    for n in range(1, 10001):
        path = parent / (name + ("" if n == 1 else f" ({n})") + suffix)
        if path.exists() or path.is_symlink():
            continue
        rel = str(path.relative_to(store.root))
        with job.tx() as db:
            recorded = db.execute(
                """INSERT INTO publications VALUES(?,?,?,?,'intent')
                   ON CONFLICT(task,part) DO UPDATE SET path=excluded.path, manifest=excluded.manifest
                   WHERE publications.state='intent'""",
                (tid, part, rel, json.dumps(manifest)),
            )
            require(recorded.rowcount, "check_publication")
        try:
            with job.tx() as db:
                check_disk(store, settings(db), task["target"], channel=task["channel"])
                safe(store, rel)
                rename_exclusive(source, path)
                confirm(db, task, part, rel, manifest)
            return
        except OSError as exc:
            if exc.errno not in (errno.EEXIST, errno.ENOTEMPTY):
                raise
    raise Fault("check_publication")
