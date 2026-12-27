"""Offline transport checks with an opt-in site that is never shipped to users."""

import io
import unittest
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import Mock, patch

import requests

from server.app import credentials, engine, sites
from server.app.models import Fault

GATE = "https://gallery.example:8443/download/123"
CDN = "https://edge.images.example:8445/asset.jpg"
FIXTURE = sites.Site(
    key="fixture",
    label="Test gallery",
    input_hosts=("gallery.example",),
    recognize=lambda path: (
        ("album", "https://gallery.example" + path, None) if path == "/demo" else None
    ),
    transport=sites.Transport(
        metadata=("gallery.example", "static.example"),
        cookies=("gallery.example",),
        media=("cdn.example",),
        media_suffixes=("images.example",),
        handoff=("gallery.example",),
        https_ports=((443, 443), (8443, 8445)),
    ),
    category="fixture",
    extractors=(("album", "demo"),),
    extract=lambda gallery, extr: iter((extr.subcategory,)),
    media=("photo",),
    cookie_required=("album",),
    default_visible=False,
)


def reply(request, status=200, location=None):
    response = requests.Response()
    response.status_code = status
    response.url = request.url
    response.request = request
    response.raw = io.BytesIO(b"")
    if location:
        response.headers["Location"] = location
    return response


class SiteTransport(unittest.TestCase):
    def setUp(self):
        self.enterContext(
            patch.object(sites, "REGISTRY", sites.registry(*sites.REGISTRY.values(), FIXTURE))
        )
        self.job = SimpleNamespace(
            task={"site": "fixture", "url": "https://gallery.example/demo", "kind": "album"},
            cursor=None,
            before_request=Mock(),
        )
        jar = credentials.parse(
            "fixture",
            b"#HttpOnly_.gallery.example\tTRUE\t/download\tTRUE\t0\tsession\tsynthetic\n"
            b"gallery.example\tFALSE\t/other\tTRUE\t0\tout_of_scope\tignore",
        )
        self.gallery = engine.Gallery(self.job, jar)
        self.addCleanup(self.gallery.media.close)

    def open(self, url):
        item = engine.MediaFile("1", "gallery", "", 0, "photo", 1, (url,))
        return self.gallery.open(item)

    def test_handoff_strips_session_and_imported_headers_every_hop(self):
        session = self.gallery.media
        session.headers.update(
            {
                "Authorization": "fixture",
                "X-Csrf-Token": "fixture",
                "Referer": GATE,
                "Origin": GATE,
                "X-Token": "fixture",
                "Cookie": "stale=value",
            }
        )
        session.cookies.set("from_session", "fixture", domain=".images.example")
        hops = []

        def send(adapter, request, **options):
            hops.append(request.url)
            self.assertIs(options["verify"], True)
            self.assertEqual(options["proxies"], {})
            port = 8443 if len(hops) == 1 else 8445
            engine.public_sockets("socket.connect", (None, ("8.8.8.8", port)))
            for address in (("8.8.8.8", 8444), ("127.0.0.1", port), ("::ffff:10.0.0.1", port)):
                with self.assertRaisesRegex(Fault, "blocked_destination"):
                    engine.public_sockets("socket.connect", (None, address))
            for header in ("Authorization", "X-Csrf-Token", "X-Token", "Referer", "Origin"):
                self.assertNotIn(header, request.headers)
            if len(hops) == 1:
                self.assertEqual(request.headers.get("Cookie"), "session=synthetic")
                return reply(request, 302, CDN)
            self.assertNotIn("Cookie", request.headers)
            return reply(request, 307, "/final.jpg") if len(hops) == 2 else reply(request)

        with patch.object(requests.adapters.HTTPAdapter, "send", send):
            self.open(GATE).close()
        self.assertEqual(hops, [GATE, CDN, "https://edge.images.example:8445/final.jpg"])
        self.assertEqual(self.job.before_request.call_count, 3)
        with self.assertRaises(Fault):
            engine.public_sockets("socket.connect", (None, ("8.8.8.8", 8443)))

    def test_open_switches_sources_only_on_recoverable_errors(self):
        item = engine.MediaFile("1", "gallery", "", 0, "photo", 1, (GATE, CDN))
        for error in (requests.Timeout(), 404, 503, 401, 403, 429, 502):

            def send(adapter, request, error=error, **kwargs):
                if request.url == CDN:
                    self.assertNotIn("Cookie", request.headers)
                    return reply(request)
                if isinstance(error, Exception):
                    raise error
                response = reply(request, error)
                if error == 502:
                    response.headers["Retry-After"] = "300"
                return response

            with (
                self.subTest(error=error),
                patch.object(
                    requests.adapters.HTTPAdapter, "send", autospec=True, side_effect=send
                ) as transport,
            ):
                if error in (401, 403, 429, 502):
                    with self.assertRaises(Fault):
                        self.gallery.open(item)
                    self.assertEqual(transport.call_count, 1)
                else:
                    self.gallery.open(item).close()
                    self.assertEqual(transport.call_count, 2)

    def test_refresh_does_not_expand_media_scope(self):
        item = engine.MediaFile("1", "gallery", "", 0, "photo", 1, (GATE,))
        self.gallery.definition = replace(
            FIXTURE, refresh_item=lambda extr, media: (CDN, "https://untrusted.example/file")
        )
        with self.assertRaisesRegex(Fault, "blocked_destination"):
            self.gallery.refresh_item(item)

    def test_redirect_cannot_reenter_gate_or_escape_site(self):
        for target in (
            GATE,
            "https://api.x.com/data",
            CDN.replace("8445", "8446"),
            "http://cdn.example/",
        ):
            with (
                self.subTest(target=target),
                patch.object(
                    requests.adapters.HTTPAdapter,
                    "send",
                    return_value=reply(requests.Request("GET", CDN).prepare(), 302, target),
                ) as send,
            ):
                with self.assertRaisesRegex(Fault, "blocked_destination"):
                    self.open(CDN)
                self.assertEqual(send.call_count, 1)

    def test_suffix_is_label_bounded_and_ports_are_local_to_a_site(self):
        for url in (CDN, "https://nested.edge.images.example:8444/a", "https://cdn.example/a"):
            engine.check_url("fixture", url, True)
        for url in (
            "https://images.example/a",
            "https://otherimages.example/a",
            "https://bad..images.example/a",
            "https://edge.images.example.bad.example/a",
            "https://user@edge.images.example/a",
            "https://cdn.example:65536/a",
            "https://cdn.example:0/a",
            "https://cdn.example:/a",
            "https://cdn.example:8442/a",
            "https://cdn.example:8446/a",
            "https://static.example/a",
            GATE,
        ):
            with self.subTest(url=url), self.assertRaisesRegex(Fault, "blocked_destination"):
                engine.check_url("fixture", url, True)
        for key, url in (
            ("x", "https://pbs.twimg.com:8443/a"),
            ("x", "https://other.twimg.com/a"),
            ("artstation", "https://www.artstation.com/a"),
        ):
            with self.assertRaises(Fault):
                engine.check_url(key, url, True, initial=True)
        with self.assertRaises(Fault):
            engine.check_url("fixture", CDN, False)
        with self.assertRaisesRegex(Fault, "unrelated_domain"):
            credentials.parse("fixture", b".images.example\tTRUE\t/\tTRUE\t0\tsession\tfake")

    def test_tls_failure_and_anonymous_media_401_do_not_invalidate_site_cookie(self):
        with (
            patch.object(
                requests.adapters.HTTPAdapter, "send", side_effect=requests.exceptions.SSLError()
            ),
            self.assertRaisesRegex(Fault, "tls_error"),
        ):
            self.open(GATE)
        with self.assertRaises(Fault):
            engine.public_sockets("socket.connect", (None, ("8.8.8.8", 8443)))
        with (
            patch.object(
                requests.adapters.HTTPAdapter,
                "send",
                return_value=reply(requests.Request("GET", CDN).prepare(), 401),
            ),
            self.assertRaisesRegex(Fault, "login_required"),
        ):
            self.open(CDN)

    def test_invalid_registrations_fail_at_definition_time(self):
        for fields in (
            {"media_suffixes": ("example",)},
            {"handoff": ("static.example",)},
            {"media": ("gallery.example",)},
            {"https_ports": ((9000, 8443),)},
            {"https_ports": ((0, 443),)},
            {"https_ports": ((443, 65536),)},
        ):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                replace(FIXTURE.transport, **fields)
        for duplicate in (FIXTURE, replace(FIXTURE, key="another")):
            with self.assertRaises(ValueError):
                sites.registry(FIXTURE, duplicate)
        with self.assertRaises(ValueError):
            sites.registry(
                sites.get("x"),
                replace(sites.get("x"), key="second", input_hosts=("second.example",)),
            )

    def test_registry_dispatch_uses_declared_adapter_and_session(self):
        extr = Mock(category="fixture", subcategory="demo")
        with patch.object(engine.extractor, "find", return_value=extr):
            self.assertEqual(list(self.gallery), ["demo"])
        extr.initialize.assert_called_once_with()
        self.assertFalse(extr.session.trust_env)
        self.assertIsInstance(extr.session.adapters["https://"], engine.Adapter)
        self.assertNotIn("http://", extr.session.adapters)

    def test_gate_requires_a_matching_cookie_path_and_authenticated_job(self):
        anonymous = engine.Gallery(self.job, [])
        self.addCleanup(anonymous.media.close)
        anonymous.media.headers["Cookie"] = "ignored=value"

        def send(adapter, request, **options):
            self.assertNotIn("Cookie", request.headers)
            return reply(request)

        with patch.object(requests.adapters.HTTPAdapter, "send", send):
            self.open(GATE.replace("/download/", "/downloads/")).close()
            anonymous.open(engine.MediaFile("1", "gallery", "", 0, "photo", 1, (GATE,))).close()

    def test_registry_dispatch_rejects_wrong_extractor(self):
        extr = Mock(category="wrong", subcategory="demo")
        with (
            patch.object(engine.extractor, "find", return_value=extr),
            self.assertRaisesRegex(Fault, "unsupported_extractor"),
        ):
            list(self.gallery)
        extr.initialize.assert_not_called()

    def test_real_extractors_keep_browser_headers_and_strict_adapter(self):
        cases = (
            ("x", "account", "https://x.com/example/media"),
            ("artstation", "project", "https://www.artstation.com/artwork/Abc"),
        )
        for site_key, kind, url in cases:
            with self.subTest(site=site_key):
                captured = {}
                original = sites.get(site_key)

                def fake_extract(gallery, extr, captured=captured):
                    captured["session"] = extr.session
                    captured["ua"] = extr.session.headers.get("User-Agent", "")
                    captured["media_ua"] = gallery.media.headers.get("User-Agent", "")
                    captured["trust_env"] = extr.session.trust_env
                    captured["https_adapter"] = extr.session.adapters.get("https://")
                    captured["has_http"] = "http://" in extr.session.adapters
                    gallery.completed = True
                    return iter(())

                patched = replace(original, extract=fake_extract)
                job = SimpleNamespace(
                    task={"site": site_key, "url": url, "kind": kind, "revision": None},
                    cursor=None,
                    before_request=Mock(),
                )
                with (
                    patch.object(
                        sites,
                        "REGISTRY",
                        sites.registry(
                            *(patched if s.key == site_key else s for s in sites.REGISTRY.values())
                        ),
                    ),
                    patch.object(
                        requests.adapters.HTTPAdapter,
                        "send",
                        side_effect=AssertionError("unexpected network"),
                    ),
                ):
                    gallery = engine.Gallery(job, [])
                    try:
                        self.assertEqual(list(gallery), [])
                    finally:
                        gallery.media.close()
                self.assertIn("Mozilla/", captured["ua"])
                self.assertFalse(captured["ua"].startswith("python-requests"))
                self.assertEqual(captured["media_ua"], captured["ua"])
                self.assertFalse(captured["trust_env"])
                self.assertIsInstance(captured["https_adapter"], engine.Adapter)
                self.assertFalse(captured["has_http"])
