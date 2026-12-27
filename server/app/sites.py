"""Trusted, built-in gallery sites. Only presentation and input capabilities reach the UI."""

import re
from collections.abc import Callable
from dataclasses import dataclass
from types import MappingProxyType
from typing import Annotated
from urllib.parse import unquote, urlsplit

from pydantic import AfterValidator

from . import extractors
from .models import Fault, Media, require


def valid_host(host):
    return (
        isinstance(host, str)
        and len(host) <= 253
        and bool(re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", host))
    )


@dataclass(frozen=True, kw_only=True)
class Transport:
    # Cookie scopes and first-hop gates are always exact, even if media use suffixes.
    metadata: tuple[str, ...]
    media: tuple[str, ...]
    cookies: tuple[str, ...] = ()
    media_suffixes: tuple[str, ...] = ()
    handoff: tuple[str, ...] = ()
    https_ports: tuple[tuple[int, int], ...] = ((443, 443),)

    def allows_media(self, host):
        return host in self.media or any(host.endswith("." + s) for s in self.media_suffixes)

    def allows_port(self, port):
        return any(low <= port <= high for low, high in self.https_ports)

    def __post_init__(self):
        for host in (*self.metadata, *self.media, *self.media_suffixes):
            if not valid_host(host):
                raise ValueError("invalid site host")
        if not set(self.handoff) <= set(self.cookies) <= set(self.metadata):
            raise ValueError("invalid site cookie scope")
        if any(self.allows_media(host) for host in self.metadata):
            raise ValueError("metadata and media hosts must be disjoint")
        if not self.https_ports or any(
            type(low) is not int or type(high) is not int or not 1 <= low <= high <= 65535
            for low, high in self.https_ports
        ):
            raise ValueError("invalid HTTPS port range")


@dataclass(frozen=True, kw_only=True)
class Site:
    key: str
    label: str
    input_hosts: tuple[str, ...]
    recognize: Callable[[str], tuple[str, str, str | None] | None]
    transport: Transport
    category: str
    extractors: tuple[tuple[str, str], ...]
    extract: Callable
    media: tuple[Media, ...]
    examples: tuple[str, ...] = ()
    default_visible: bool = True
    cookie_required: tuple[str, ...] = ()
    account_url: Callable[[str], str] | None = None
    identity: Callable | None = None
    prepare_session: Callable | None = None
    # A live, managed extractor and a frozen item in, replacement URLs only out.
    client_id_host: str | None = None
    host_path: Callable | None = None
    validate_media: Callable | None = None
    refresh_item: Callable[[object, extractors.MediaFile], tuple[str, ...]] | None = None
    required_tokens: tuple[tuple[str, tuple[str, ...]], ...] = ()
    csrf_cookie: str | None = None
    login_redirect: str | None = None

    def metadata(self):
        return {
            "key": self.key,
            "label": self.label,
            "kinds": list(dict(self.extractors)),
            "media": self.media,
            "cookie_domains": self.transport.cookies,
            "cookie_required": self.cookie_required,
            "default_visible": self.default_visible,
            "examples": self.examples,
        }


def artstation_path(path):
    if re.fullmatch(r"/artwork/[A-Za-z0-9_]{1,64}", path):
        return "project", "https://www.artstation.com" + path, None
    if re.fullmatch(r"/[a-zA-Z0-9_-]{1,50}/albums/[0-9]{1,20}", path):
        return "album", "https://www.artstation.com" + path, None


def account_url(handle):
    return f"https://x.com/{handle}/media"


def twitter_path(path):
    match = re.fullmatch(
        r"/([A-Za-z0-9_]{1,15})(?:/media|/status/([0-9]{1,22})(?:/(?:photo|video)/[1-9][0-9]?)?)?",
        path,
    )
    if not match or match[1].lower() in (
        "home",
        "explore",
        "i",
        "login",
        "settings",
        "search",
        "intent",
        "messages",
        "notifications",
    ):
        return None
    name = match[1].lower()
    if match[2]:
        return "post", f"https://x.com/{name}/status/{match[2]}", name
    return "account", account_url(name), name


def twitter_identity(jar):
    for domain, path, name, value, _ in jar:
        if domain in (".x.com", "x.com") and path == "/" and name == "twid":
            match = re.fullmatch(r"u=([0-9]+)", unquote(value).strip('"'))
            if match:
                return match[1]


def twitter_session(session, jar):
    # gallery-dl reads its token from this jar. The adapter rebuilds every wire Cookie.
    for domain, path, name, value, _ in jar:
        if domain in (".x.com", "x.com") and path == "/":
            session.cookies.set(name, value, domain=".x.com", path=path, secure=True)
    if jar:
        require(
            session.cookies.get("auth_token", domain=".x.com")
            and session.cookies.get("ct0", domain=".x.com"),
            "credential_unavailable",
        )


def registry(*definitions):
    sites = {}
    hosts = set()
    for site in definitions:
        kinds = dict(site.extractors)
        if (
            not re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", site.key)
            or site.key in sites
            or not site.input_hosts
            or not all(map(valid_host, site.input_hosts))
            or hosts.intersection(site.input_hosts)
            or not kinds
            or len(kinds) != len(site.extractors)
            or not kinds.keys() <= {"project", "album", "post", "account"}
            or (site.client_id_host and site.client_id_host not in site.transport.metadata)
            or not site.media
            or not set(site.media) <= {"photo", "animated_gif", "video"}
            or not set(site.cookie_required) <= kinds.keys()
            or (site.cookie_required and not site.transport.cookies)
            or ("account" in kinds) != (site.account_url is not None)
        ):
            raise ValueError("invalid or ambiguous site registration")
        sites[site.key] = site
        hosts.update(site.input_hosts)
    # Existing account_sources rows have no site column. Never guess their provider.
    if sum(s.account_url is not None for s in definitions) > 1:
        raise ValueError("multiple account providers require a storage migration")
    return MappingProxyType(sites)


REGISTRY = registry(
    Site(
        key="artstation",
        label="ArtStation",
        input_hosts=("artstation.com", "www.artstation.com"),
        recognize=artstation_path,
        category="artstation",
        extractors=(("project", "image"), ("album", "album")),
        extract=extractors.artstation,
        media=("photo",),
        examples=("https://www.artstation.com/artwork/Example",),
        transport=Transport(
            metadata=("artstation.com", "www.artstation.com"),
            cookies=("artstation.com", "www.artstation.com"),
            media=(
                "cdna.artstation.com",
                "cdnb.artstation.com",
                "cdn.artstation.com",
                "cdna.artstation.com.cdn.cloudflare.net",
                "cdnb.artstation.com.cdn.cloudflare.net",
            ),
        ),
    ),
    Site(
        key="x",
        label="X (Twitter)",
        input_hosts=("x.com", "www.x.com", "twitter.com", "www.twitter.com"),
        recognize=twitter_path,
        category="twitter",
        extractors=(("post", "tweet"), ("account", "media")),
        extract=extractors.twitter,
        media=("photo", "animated_gif", "video"),
        examples=(
            "https://x.com/example/media",
            "https://x.com/example/status/1234567890",
        ),
        transport=Transport(
            metadata=("x.com", "api.x.com", "abs.twimg.com"),
            cookies=("x.com", "api.x.com"),
            media=("pbs.twimg.com", "video.twimg.com"),
        ),
        cookie_required=("account",),
        account_url=account_url,
        identity=twitter_identity,
        prepare_session=twitter_session,
        required_tokens=(("x.com", ("ct0", "auth_token")),),
        csrf_cookie="ct0",
        login_redirect="/login",
    ),
)


def validate_key(key: str) -> str:
    if key not in REGISTRY:
        raise ValueError("unsupported site")
    return key


SiteKey = Annotated[str, AfterValidator(validate_key)]


def get(key):
    require(key in REGISTRY, "unsupported_site", 422)
    return REGISTRY[key]


def historical_url(handle):
    provider = next((s for s in REGISTRY.values() if s.account_url), None)
    require(provider, "invalid_account")
    return provider.account_url(handle)


def identify(value):
    value = (value or "").strip()
    require(
        value.startswith("https://") and not re.search(r"[\s\\\x00-\x1f]", value),
        "unsupported_url",
    )
    try:
        url = urlsplit(value)
    except ValueError:
        raise Fault("unsupported_url") from None
    for site in REGISTRY.values():
        if url.netloc.lower() in site.input_hosts:
            if site.host_path and not site.host_path(url.netloc.lower(), url.path):
                continue
            result = site.recognize(url.path.rstrip("/"))
            if result and result[0] in dict(site.extractors):
                return site, *result
    raise Fault("unsupported_url")
