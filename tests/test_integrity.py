from contextlib import closing
import hashlib
from pathlib import Path
import sqlite3
import tempfile
import unittest

from server.app.integrity import sha256_file, verify_sqlite_snapshot


class IntegrityTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "测试 snapshot.db"

    def test_multichunk_file(self):
        data = b"nfm" * 400_000
        self.path.write_bytes(data)
        self.assertEqual(sha256_file(self.path), hashlib.sha256(data).hexdigest())

    def test_snapshot_is_read_only(self):
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("CREATE TABLE sample(id INTEGER PRIMARY KEY)")
            conn.commit()
        original = self.path.read_bytes()
        self.assertEqual(verify_sqlite_snapshot(self.path), "ok")
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])

    def test_reject_missing_empty_and_damaged(self):
        with self.assertRaisesRegex(ValueError, "missing_sqlite_db"):
            verify_sqlite_snapshot(self.path)
        for data in (b"", b"invalid database"):
            self.path.write_bytes(data)
            with self.assertRaisesRegex(ValueError, "sqlite_integrity_failed"):
                verify_sqlite_snapshot(self.path)

    def test_reject_non_standalone_snapshot(self):
        self.path.write_bytes(b"sample")
        for suffix in ("-wal", "-shm", "-journal"):
            with self.subTest(suffix=suffix):
                sidecar = self.path.with_name(self.path.name + suffix)
                sidecar.touch()
                with self.assertRaisesRegex(ValueError, "not_standalone_snapshot"):
                    verify_sqlite_snapshot(self.path)
                sidecar.unlink()
