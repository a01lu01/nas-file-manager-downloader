"""Unit tests for Cookie parsing, format compatibility, and error granularity."""

import json
import unittest

from server.app import credentials, sites
from server.app.models import Fault

FUTURE = 1893456000  # 2030-01-01T00:00:00Z
AS_OF = 1700000000
HOST, API_HOST = sites.get("x").transport.cookies[:2]


class CredentialsParseTests(unittest.TestCase):
    def test_netscape_values_with_equals_and_quotes(self):
        raw = (
            "# Netscape HTTP Cookie File\n"
            f"#HttpOnly_.{HOST}\tTRUE\t/\tTRUE\t{FUTURE}\tauth_token\tabc123==\n"
            f".{HOST}\tTRUE\t/\tTRUE\t{FUTURE}\ttwid\t\"u=123456789\"\n"
            f".{HOST}\tTRUE\t/\tTRUE\t0\tpersonalization_id\t\"v1_abcDEF+/==\"\n"
            f".{HOST}\tTRUE\t/\tTRUE\t0\tempty_val\t\n"
        ).encode("utf-8")
        jar = credentials.parse("x", raw, as_of=AS_OF)
        self.assertEqual(len(jar), 4)
        self.assertEqual(jar[0][2:4], ("auth_token", "abc123=="))
        self.assertEqual(jar[1][2:4], ("twid", '"u=123456789"'))
        self.assertEqual(jar[2][2:4], ("personalization_id", '"v1_abcDEF+/=="'))
        self.assertEqual(jar[3][2:4], ("empty_val", ""))

    def test_netscape_expiry_and_flag_compatibility(self):
        raw = (
            f"{HOST}\ttrue\t/\tfalse\t{FUTURE}.789\tfloat_exp\tval=1\n"
            f".{HOST}\tfalse\t/\tTRUE\t{FUTURE * 1000 + 456}\tms_exp\tval=2\n"
            f".{HOST}\tTRUE\t/\ttrue\t-1\tneg_session\tval=3\n"
            f".{HOST}\tTRUE\t/\tfalse\t\tempty_session\tval=4\n"
        ).encode("utf-8")
        jar = credentials.parse("x", raw, as_of=AS_OF)
        self.assertEqual(
            jar,
            [
                (f".{HOST}", "/", "float_exp", "val=1", FUTURE),
                (HOST, "/", "ms_exp", "val=2", FUTURE),
                (f".{HOST}", "/", "neg_session", "val=3", 0),
                (f".{HOST}", "/", "empty_session", "val=4", 0),
            ],
        )

    def test_json_array_format(self):
        payload = [
            {
                "domain": f".{HOST}",
                "hostOnly": False,
                "path": "/",
                "secure": True,
                "httpOnly": True,
                "expirationDate": FUTURE + 0.5,
                "name": "auth_token",
                "value": "token_with==equals",
            },
            {
                "domain": API_HOST,
                "hostOnly": True,
                "path": "/i",
                "secure": True,
                "session": True,
                "name": "ct0",
                "value": '"quoted=val"',
            },
            {
                "domain": f".{HOST}",
                "path": "/",
                "expires": 100,
                "name": "expired_one",
                "value": "old",
            },
        ]
        jar = credentials.parse("x", json.dumps(payload).encode("utf-8"), as_of=AS_OF)
        self.assertEqual(
            jar,
            [
                (f".{HOST}", "/", "auth_token", "token_with==equals", FUTURE),
                (API_HOST, "/i", "ct0", '"quoted=val"', 0),
            ],
        )

    def test_rejects_dangerous_chars_and_invalid_structures(self):
        with self.assertRaisesRegex(Fault, "invalid_cookie_encoding"):
            credentials.parse("x", f"\xff\xfe.{HOST}\tTRUE\t/\tTRUE\t0\ta\tb".encode("latin1"), as_of=AS_OF)

        for bad_val in ("a;b", "a b", "a\x00b", "a\x7fb"):
            raw = f".{HOST}\tTRUE\t/\tTRUE\t0\tname\t{bad_val}".encode("utf-8")
            with self.subTest(bad_val=bad_val), self.assertRaisesRegex(Fault, "invalid_cookie_chars"):
                credentials.parse("x", raw, as_of=AS_OF)

        for bad_line in (
            b"",
            b"# comment only\n",
            f".{HOST}\tTRUE\t/\tTRUE\t0\tonly_six".encode("utf-8"),
            f".{HOST}\tMAYBE\t/\tTRUE\t0\tname\tval".encode("utf-8"),
            f".{HOST}\tTRUE\t/\tTRUE\tnotanumber\tname\tval".encode("utf-8"),
            b"[]",
            b"[123]",
        ):
            with self.subTest(bad_line=bad_line), self.assertRaisesRegex(
                Fault, "invalid_cookie_structure"
            ):
                credentials.parse("x", bad_line, as_of=AS_OF)

        with self.assertRaisesRegex(Fault, "unrelated_domain"):
            credentials.parse("x", b".other.invalid\tTRUE\t/\tTRUE\t0\ta\tb", as_of=AS_OF)

        with self.assertRaisesRegex(Fault, "unrelated_domain"):
            credentials.parse(
                "x",
                json.dumps([{"domain": ".other.invalid", "name": "a", "value": "b"}]).encode(),
                as_of=AS_OF,
            )

        with self.assertRaisesRegex(Fault, "cookie_expired"):
            credentials.parse("x", f".{HOST}\tTRUE\t/\tTRUE\t100\ta\tb".encode("utf-8"), as_of=AS_OF)


if __name__ == "__main__":
    unittest.main()
