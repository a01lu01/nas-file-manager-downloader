"""Small read-only checks for files and offline SQLite snapshots."""

from contextlib import closing
import hashlib
from pathlib import Path
import sqlite3


def require(condition, reason):
    """校验前置条件，不满足时抛出带机器可读错误码的 ValueError。"""
    if not condition:
        raise ValueError(reason)


def sha256_file(path):
    """流式计算单个文件的 SHA-256 十六进制摘要。"""
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        while True:
            chunk = handle.read(1 << 20)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def verify_sqlite_snapshot(db_path):
    """只检查独立的离线快照。不用于仍有写入的任务库。"""
    target = Path(db_path)
    require(target.is_file() and not target.is_symlink(), "missing_sqlite_db")
    # SQLite can treat an empty file as an empty database.
    require(target.stat().st_size > 0, "sqlite_integrity_failed")
    for suffix in ("-wal", "-shm", "-journal"):
        sidecar = target.with_name(target.name + suffix)
        require(not sidecar.exists() and not sidecar.is_symlink(), "not_standalone_snapshot")
    uri = target.resolve().as_uri() + "?mode=ro&immutable=1"
    try:
        with closing(sqlite3.connect(uri, uri=True, timeout=15)) as conn:
            rows = conn.execute("PRAGMA integrity_check").fetchall()
    except sqlite3.DatabaseError as exc:
        raise ValueError("sqlite_integrity_failed") from exc

    require(len(rows) == 1 and rows[0][0] == "ok", "sqlite_integrity_failed")
    return "ok"
