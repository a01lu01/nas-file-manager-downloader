"""Pinned gallery-dl extractors, with an explicit outbound transport policy."""

import ipaddress
import logging
import re
import time
from dataclasses import dataclass
from datetime import UTC
from email.utils import parsedate_to_datetime
from urllib.parse import urljoin, urlsplit

import requests
from gallery_dl import extractor
from gallery_dl.extractor.message import Message

from .credentials import HOSTS
from .models import Fault, require

MEDIA = {
    "x": {"pbs.twimg.com", "video.twimg.com"},
    "artstation": {
        "cdna.artstation.com",
        "cdnb.artstation.com",
        "cdna.artstation.com.cdn.cloudflare.net",
        "cdn.artstation.com",
        "cdnb.artstation.com.cdn.cloudflare.net",
    },
}


def public_sockets(event, args):
    # Worker-only audit hook. Check the destination actually passed to connect,
    # not a separate DNS lookup that may have become stale.
    if event == "socket.connect":
        dest = args[1]
        try:
            address = ipaddress.ip_address(dest[0])
        except (TypeError, ValueError, IndexError):
            raise Fault("blocked_destination") from None
        if address.version == 6 and address.ipv4_mapped:
            address = address.ipv4_mapped
        require(
            address.is_global
            and not address.is_multicast
            and not address.is_reserved
            and dest[1] == 443,
            "blocked_destination",
        )


def check_url(site, url, media):
    u = urlsplit(url)
    allowed = MEDIA[site] if media else HOSTS[site] | ({"abs.twimg.com"} if site == "x" else set())
    require(u.scheme == "https" and u.netloc.lower() in allowed, "blocked_destination")
    return u


def matches(domain, path, url):
    actual = url.hostname
    return (
        domain == actual
        or domain.startswith(".")
        and (actual == domain[1:] or actual.endswith(domain))
    ) and (url.path == path or url.path.startswith(path if path.endswith("/") else path + "/"))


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
        self.cookie_response_at = None

    def send(self, request, **options):
        site = self.job.task["site"]
        url = check_url(site, request.url, self.media)
        require(request.method in ("GET", "POST"), "blocked_request")
        self.job.before_request()
        if self.media or url.hostname == "abs.twimg.com":
            for header in ("Cookie", "Authorization", "X-Csrf-Token", "Referer", "Origin"):
                request.headers.pop(header, None)
        elif self.jar:
            # Never let requests broaden a host-only import on redirected requests.
            request.headers.pop("Cookie", None)
            valid = [(d, p, n, v) for d, p, n, v, exp in self.jar if not exp or exp > time.time()]
            if site == "x" and url.hostname == "x.com":
                require(
                    {"ct0", "auth_token"} <= {n for d, p, n, v in valid if matches(d, p, url)},
                    "credential_unavailable",
                )
            pairs = [f"{n}={v}" for d, p, n, v in valid if matches(d, p, url)]
            if pairs:
                request.headers["Cookie"] = "; ".join(pairs)
            if not any(n == "ct0" and matches(d, p, url) for d, p, n, v in valid):
                request.headers.pop("X-Csrf-Token", None)
        options.update(timeout=(10, 30), verify=True, proxies={})
        try:
            response = super().send(request, **options)
        except requests.exceptions.SSLError:
            raise Fault("tls_error") from None
        except requests.RequestException:
            raise Fault("network") from None
        try:
            status_error(response, bool(self.jar))
            if (
                site == "x"
                and self.jar
                and response.is_redirect
                and "/login" in response.headers.get("Location", "")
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
                    int(response.headers.get("Content-Length", 0)) <= limit, "metadata_too_large"
                )
                buf = bytearray()
                for chunk in response.iter_content(65536):
                    buf.extend(chunk)
                    require(len(buf) <= limit, "metadata_too_large")
                response._content = bytes(buf)
                if self.jar and request.headers.get("Cookie"):
                    self.cookie_response_at = time.time()
            return response
        except Exception:
            response.close()
            raise


@dataclass(frozen=True)
class MediaFile:
    key: str
    post: str
    author: str
    published: float
    kind: str
    ordinal: int
    urls: tuple[str, ...]


def numeric(value):
    result = str(value)
    require(re.fullmatch(r"[0-9]{1,24}", result), "invalid_identifier")
    return result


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
        self.media.mount("https://", Adapter(job, [], True))
        self.media.adapters.pop("http://")

    def open(self, item):
        for url in item.urls:
            check_url(self.task["site"], url, True)
            try:
                return self.media.get(url, stream=True, headers={"Accept-Encoding": "identity"})
            except Fault as exc:
                if exc.code != "not_found":
                    raise
        raise Fault("not_found")

    def __iter__(self):
        x = self.task["site"] == "x"
        extr = extractor.find(self.task["url"])
        expected = {"project": "image", "album": "album", "account": "media", "post": "tweet"}
        require(
            extr
            and extr.category == ("twitter" if x else "artstation")
            and extr.subcategory == expected[self.task["kind"]],
            "unsupported_extractor",
        )
        options = {
            "retries": 0,
            "retries-api": 0,
            "proxy-env": False,
            "netrc": False,
            "videos": x,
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
            with requests.Session() as session:
                session.trust_env = False
                session.adapters.pop("http://")
                metadata = Adapter(self.job, self.jar, False)
                session.mount("https://", metadata)
                extr.session = session
                if x:
                    for d, p, n, v, _ in self.jar:
                        if d in (".x.com", "x.com") and p == "/":
                            session.cookies.set(n, v, domain=".x.com", path=p, secure=True)
                    if self.jar:
                        require(
                            session.cookies.get("auth_token", domain=".x.com")
                            and session.cookies.get("ct0", domain=".x.com"),
                            "credential_unavailable",
                        )
                extr.initialize()
                if x:
                    yield from self.twitter(extr)
                else:
                    yield from self.artstation(extr)
                require(not self.warnings.failed, "incomplete_scan")
                # A local file check, an anonymous response or a login page is not evidence.
                if self.completed and metadata.cookie_response_at is not None:
                    with self.job.tx() as db:
                        db.execute(
                            """UPDATE site_credentials SET last_verified=?
                                      WHERE site=? AND revision=? AND invalid=0""",
                            (metadata.cookie_response_at, self.task["site"], self.task["revision"]),
                        )
        finally:
            extr.log.removeHandler(self.warnings)
            self.media.close()

    def artstation(self, extr):
        if self.task["kind"] == "album":

            def pages():
                total = None
                seen = set()
                page = 1
                while True:
                    url = f"{extr.root}/users/{extr.user}/projects.json"
                    data = extr.request_json(url, params={"album_id": extr.album_id, "page": page})
                    if total is None:
                        total = data["total_count"]
                    require(
                        total == data["total_count"] and (data["data"] or not total),
                        "incomplete_scan",
                    )
                    for entry in data["data"]:
                        require(entry["hash_id"] not in seen, "incomplete_scan")
                        seen.add(entry["hash_id"])
                        yield entry
                    self.job.page(None)
                    if len(seen) == total:
                        break
                    require(len(seen) < total, "incomplete_scan")
                    page += 1

            extr.projects = pages
        count = 0
        for kind, url, data in extr:
            if kind == Message.Directory:
                self.title = str(data.get("album", {}).get("title") or data["title"])
                require(
                    data["asset"].get("has_image") and not data["asset"].get("has_embedded_player"),
                    "unsupported_attachment",
                )
            elif kind == Message.Url:
                count += 1
                key = numeric(data["asset"]["id"])
                alternatives = tuple(
                    u for u in data.get("_fallback", ()) if "/4k/" in u or "/large/" in u
                )
                yield MediaFile(key, "gallery", "", 0, "photo", count, (url, *alternatives))
            else:
                raise Fault("unsupported_attachment")
        if self.task["kind"] == "project":
            self.job.page(None)
        require(count, "empty_gallery")
        self.completed = True

    def twitter(self, extr):
        account = self.task["kind"] == "account"
        original = extr._update_cursor
        seen = {self.job.cursor} if self.job.cursor else set()

        def cursor(value):
            require(not value or value not in seen, "incomplete_scan")
            seen.add(value)
            require(not self.warnings.failed, "incomplete_scan")
            self.completed = value is None
            self.job.page(value)
            return original(value)

        extr._update_cursor = cursor
        # Retain the site's stable media ID before gallery-dl flattens the post.
        extract = extr._extract_files

        def files(legacy, tweet):
            result = extract(legacy, tweet)
            entities = legacy.get("extended_entities", {}).get("media", [])
            require(len(result) == len(entities), "missing_media")
            for file, entity in zip(result, entities):
                file["nfm_id"] = numeric(entity.get("id_str") or entity["id"])
            return result

        extr._extract_files = files

        def throttled(response):
            reset = response.headers.get("x-rate-limit-reset", "")
            raise Fault(
                "rate_limited", wait=max(0, int(reset) - time.time()) if reset.isdecimal() else 0
            )

        extr.api._handle_ratelimit = throttled
        call = extr.api._call

        def checked(*args, **kwargs):
            data = call(*args, **kwargs)
            if data.get("errors"):
                codes = {e.get("code") for e in data["errors"]}
                if codes & {32, 89, 215}:
                    raise Fault("credential_invalid")
                raise Fault("rate_limited" if 88 in codes else "incomplete_scan")
            if account and args and args[0].endswith("/UserMedia"):
                instructions = data["data"]["user"]["result"]["timeline"]["timeline"][
                    "instructions"
                ]
                require(
                    any(
                        i.get("type")
                        in (
                            "TimelineAddEntries",
                            "TimelineAddToModule",
                            "TimelineTerminateTimeline",
                        )
                        for i in instructions
                    ),
                    "incomplete_scan",
                )
                for instruction in instructions:
                    for entry in instruction.get("entries", []):
                        if entry["entryId"].startswith("cursor-bottom-"):
                            bottom = entry.get("content", {})
                            value = bottom.get("itemContent", bottom).get("value")
                            require(not value or value not in seen, "incomplete_scan")
                        require(not entry["entryId"].startswith("tombstone-"), "missing_media")
            return data

        extr.api._call = checked
        found = False
        for kind, url, data in extr:
            if kind == Message.Directory:
                continue
            require(
                kind == Message.Url and data.get("type") in ("photo", "animated_gif", "video"),
                "unsupported_attachment",
            )
            post = numeric(data["tweet_id"])
            author = numeric(data["author"]["id"])
            if (
                data.get("retweet_id")
                or data.get("quote_id")
                or str(data.get("source_id") or post) != post
            ):
                continue
            if account:
                self.author = numeric(extr._user_obj["rest_id"])
                if author != self.author:
                    continue
            elif post != self.task["url"].split("/")[-1]:
                continue
            date = data["date"]
            when = (date if date.tzinfo else date.replace(tzinfo=UTC)).timestamp()
            found = True
            yield MediaFile(
                post + "_" + data["nfm_id"],
                post,
                author,
                when,
                data["type"],
                int(data["num"]),
                (url,),
            )
        if account:
            self.author = numeric(extr._user_obj["rest_id"])
            require(self.completed, "incomplete_scan")
        else:
            require(found, "empty_gallery")
            self.job.page(None)
            self.completed = True
