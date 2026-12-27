"""Pinned gallery-dl extractors, with an explicit outbound transport policy."""

import ipaddress
import logging
import re
import time
from contextvars import ContextVar
from email.utils import parsedate_to_datetime
from urllib.parse import urljoin, urlsplit

import requests
from gallery_dl import extractor, util

from . import sites
from .extractors import MediaFile, numeric
from .models import Fault, require

__all__ = ("Gallery", "MediaFile", "numeric", "public_sockets")

# Bind the audit check to the port selected for this one validated HTTPS request.
_connect_port = ContextVar("nfm_connect_port", default=443)


def public_sockets(event, args):
    # Worker-only audit hook. Check the destination actually passed to connect,
    # not a separate DNS lookup that may have become stale.
    if event == "socket.connect":
        dest = args[1]
        try:
            address = ipaddress.ip_address(dest[0])
        except (TypeError, ValueError, IndexError):
            raise Fault("blocked_destination") from None
        public_address(address)
        require(dest[1] == _connect_port.get(), "blocked_destination")


def public_address(address):
    if address.version == 6 and address.ipv4_mapped:
        address = address.ipv4_mapped
    require(
        address.is_global
        and not address.is_multicast
        and not address.is_reserved
        and not address.is_loopback
        and not address.is_link_local,
        "blocked_destination",
    )


def direct_send(adapter, request, port):
    token = _connect_port.set(port)
    try:
        return adapter.send(request, stream=True, timeout=(10, 30), verify=True, proxies={})
    finally:
        _connect_port.reset(token)


def check_url(site, url, media, *, initial=False):
    policy = sites.get(site).transport
    try:
        u = urlsplit(url)
        host, port = u.hostname, u.port
    except ValueError:
        raise Fault("blocked_destination") from None
    require(
        u.scheme == "https"
        and not re.search(r"[\s\\\x00-\x1f\x7f]", url)
        and sites.valid_host(host)
        and u.netloc.lower() == (host if port is None else f"{host}:{port}")
        and policy.allows_port(443 if port is None else port),
        "blocked_destination",
    )
    if media:
        # Only an extractor-supplied first URL may be an authenticated gateway.
        require(
            policy.allows_media(host) or (initial and host in policy.handoff),
            "blocked_destination",
        )
    else:
        require(host in policy.metadata, "blocked_destination")
    return u


def matches(domain, path, url):
    actual = url.hostname
    return (
        domain == actual
        or domain.startswith(".")
        and (actual == domain[1:] or actual.endswith(domain))
    ) and (url.path == path or url.path.startswith(path if path.endswith("/") else path + "/"))


def validate_media(site, response, prefix):
    definition = sites.get(site)
    if definition.validate_media:
        definition.validate_media(response, prefix)
    content = prefix.lstrip().lower()
    require(
        "text/html" not in response.headers.get("Content-Type", "").lower()
        and not content.startswith((b"<html", b"<!doctype html", b"<head", b"<body")),
        "unexpected_response",
    )


def recoverable(error):
    # Never immediately retry a server-imposed wait, even on a 503 response.
    return error.code in ("network", "not_found") and not error.wait


def status_error(response, authenticated):
    code = response.status_code
    if code == 429 or 500 <= code < 600:
        value = response.headers.get("Retry-After", "0")
        try:
            wait = (
                int(value)
                if value.isdecimal()
                else parsedate_to_datetime(value).timestamp() - time.time()
            )
        except (ValueError, TypeError, OverflowError):
            wait = 0
        raise Fault("rate_limited" if code == 429 else "network", wait=min(2**40, max(0, wait)))
    if code == 401:
        raise Fault("credential_invalid" if authenticated else "login_required")
    if code == 403:
        raise Fault("access_denied")
    if code in (404, 410):
        raise Fault("not_found")
    require(code in (200, 301, 302, 303, 307, 308), "unexpected_status")


class Adapter(requests.adapters.HTTPAdapter):
    """requests invokes the adapter again on *every* redirect."""

    def __init__(self, job, jar, media):
        super().__init__(max_retries=0)
        self.job = job
        self.jar = jar
        self.media = media
        self.first_hop = False
        self.cookie_response_at = None

    def send(self, request, **options):
        site = self.job.task["site"]
        definition = sites.get(site)
        initial, self.first_hop = self.first_hop, False
        url = check_url(site, request.url, self.media, initial=initial)
        require(
            request.method in ("GET", "POST") and (not self.media or request.method == "GET"),
            "blocked_request",
        )
        self.job.before_request(media=self.media)
        trusted = url.hostname in definition.transport.cookies
        if self.media or not trusted:
            # Redirects can rebuild cookies from the session jar and copy custom auth headers.
            for header in list(request.headers):
                if (
                    header.lower() == "authorization"
                    and not self.media
                    and url.hostname == definition.client_id_host
                    and re.fullmatch(r"Client-ID [a-zA-Z0-9]{5,64}", request.headers[header])
                ):
                    continue
                if header.lower() not in (
                    "accept",
                    "accept-encoding",
                    "user-agent",
                    "connection",
                    "range",
                ):
                    del request.headers[header]
        if trusted and self.jar:
            # Never let requests broaden a host-only import on redirected requests.
            request.headers.pop("Cookie", None)
            pairs = [
                (n, v)
                for d, p, n, v, exp in self.jar
                if (not exp or exp > time.time()) and matches(d, p, url)
            ]
            names = {n for n, _ in pairs}
            required = dict(definition.required_tokens).get(url.hostname, ())
            require(names.issuperset(required), "credential_unavailable")
            if pairs:
                request.headers["Cookie"] = "; ".join(f"{n}={v}" for n, v in pairs)
            if definition.csrf_cookie not in names:
                request.headers.pop("X-Csrf-Token", None)
        options.update(timeout=(10, 20 if self.media else 30), verify=True, proxies={})
        token = _connect_port.set(url.port or 443)
        try:
            response = super().send(request, **options)
        except requests.exceptions.SSLError:
            raise Fault("tls_error") from None
        except requests.RequestException:
            raise Fault("network") from None
        finally:
            _connect_port.reset(token)
        try:
            authenticated = bool(trusted and self.jar and request.headers.get("Cookie"))
            if (
                url.hostname == definition.client_id_host
                and response.status_code in (403, 429)
                and response.headers.get("X-Ratelimit-ClientRemaining") == "0"
            ):
                raise Fault("quota_exceeded")
            status_error(response, authenticated)
            if (
                authenticated
                and definition.login_redirect
                and response.is_redirect
                and definition.login_redirect in response.headers.get("Location", "")
            ):
                raise Fault("credential_invalid")
            if response.is_redirect:
                require(request.method == "GET", "blocked_redirect")
                check_url(site, urljoin(request.url, response.headers["Location"]), self.media)
                response.close()
                response._content = b""
                response._content_consumed = True
            elif not self.media:
                limit = 16 * 1024**2
                require(
                    int(response.headers.get("Content-Length", 0)) <= limit,
                    "metadata_too_large",
                )
                buf = bytearray()
                for chunk in response.iter_content(65536):
                    buf.extend(chunk)
                    require(len(buf) <= limit, "metadata_too_large")
                response._content = bytes(buf)
                if authenticated:
                    self.cookie_response_at = time.time()
            return response
        except Exception:
            response.close()
            raise


class Warnings(logging.Handler):
    """Keep a failure flag only; upstream messages may contain access details."""

    def emit(self, record):
        self.failed = True


class Gallery:
    def __init__(self, job, jar):
        self.job = job
        self.task = job.task
        self.title = self.task["url"].rsplit("/", 1)[-1]
        self.author = None
        self.jar = jar
        self.completed = False
        self.warnings = Warnings(logging.WARNING)
        self.warnings.failed = False
        self.media = requests.Session()
        self.media.trust_env = False
        self.media.headers["User-Agent"] = util.USERAGENT_FIREFOX
        self.definition = sites.get(self.task["site"])
        self.extractor = None
        gate_jar = jar if self.definition.transport.handoff else []
        self.media_adapter = Adapter(job, gate_jar, True)
        self.media.mount("https://", self.media_adapter)
        self.media.adapters.pop("http://")

    def refresh_item(self, item):
        refresh = self.definition.refresh_item
        if refresh is None:
            return ()
        urls = refresh(self.extractor, item)
        for url in urls:
            check_url(self.task["site"], url, True, initial=True)
        return urls

    def open(self, item):
        last = Fault("not_found")
        for url in item.urls:
            check_url(self.task["site"], url, True, initial=True)
            try:
                # This single-job session consumes the grant before sending the first request.
                self.media_adapter.first_hop = True
                return self.media.get(url, stream=True, headers={"Accept-Encoding": "identity"})
            except Fault as exc:
                if not recoverable(exc):
                    raise
                if exc.code == "network":
                    last = exc
        raise last

    def __iter__(self):
        site = self.definition
        extr = extractor.find(self.task["url"])
        expected = dict(site.extractors).get(self.task["kind"])
        require(
            extr and expected and extr.category == site.category and extr.subcategory == expected,
            "unsupported_extractor",
        )
        options = {
            "retries": 0,
            "retries-api": 0,
            "proxy-env": False,
            "netrc": False,
            "videos": "video" in site.media,
            "articles": False,
            "retweets": False,
            "quoted": False,
            "external": False,
            "cards": False,
            "previews": False,
            "mviews": False,
            "ratelimit": "abort",
            "logout": False,
            "cookies-update": False,
        }
        if self.job.cursor:
            options["cursor"] = self.job.cursor
        extr.config = lambda key, default=None: options.get(key, default)
        extr.log.addHandler(self.warnings)
        extr.log.propagate = False
        try:
            init_session = getattr(extr, "_init_session", None)
            if callable(init_session):
                init_session()
            session = (
                extr.session
                if isinstance(getattr(extr, "session", None), requests.Session)
                else requests.Session()
            )
            with session:
                session.trust_env = False
                session.adapters.pop("http://", None)
                metadata = Adapter(self.job, self.jar, False)
                session.mount("https://", metadata)
                extr.session = session
                ua = session.headers.get("User-Agent")
                if ua:
                    self.media.headers["User-Agent"] = ua
                if site.prepare_session:
                    site.prepare_session(session, self.jar)
                extr.initialize()
                self.extractor = extr
                yield from site.extract(self, extr)
                require(not self.warnings.failed, "incomplete_scan")
                # A local file check, an anonymous response or a login page is not evidence.
                if self.completed and metadata.cookie_response_at is not None:
                    with self.job.tx() as db:
                        db.execute(
                            """UPDATE site_credentials SET last_verified=?
                                      WHERE site=? AND revision=? AND invalid=0""",
                            (
                                metadata.cookie_response_at,
                                self.task["site"],
                                self.task["revision"],
                            ),
                        )
        finally:
            extr.log.removeHandler(self.warnings)
