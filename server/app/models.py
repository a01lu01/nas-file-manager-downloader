"""Input normalization. No submitted URL, filename or engine option is executable."""

import hashlib
import json
import re
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Literal
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class Fault(Exception):
    def __init__(self, code, status=400, wait=0):
        super().__init__(code)
        self.code = code
        self.status = status
        self.wait = wait


def require(value, code, status=400):
    if not value:
        raise Fault(code, status)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


Rate = Annotated[int, Field(ge=0, le=10**12)]
Output = Literal["folder", "cbz", "zip"]
Site = Literal["artstation", "x"]
Media = Literal["photo", "video", "animated_gif"]


class Channel(Model):
    enabled: bool = False
    download_limit_bps: Rate = 0


class Channels(Model):
    gallery: Channel = Channel()
    video: Channel = Channel()
    files: Channel = Channel()
    bt: Channel = Channel()

    @model_validator(mode="after")
    def supported(self):
        for channel in (self.video, self.files, self.bt):
            if channel.enabled or channel.download_limit_bps:
                raise ValueError("channel_unavailable")
        return self


class Settings(Model):
    channels: Channels = Channels()
    download_limit_bps: Rate = 0
    min_free_bytes: int = Field(512 * 1024**2, ge=0, le=2**60)
    max_auto_retries: int = Field(3, ge=0, le=10)
    cooldown_network_minutes: int = Field(5, ge=1, le=1440)
    request_interval_ms: int = Field(1000, ge=0, le=60000)
    item_interval_ms: int = Field(1000, ge=0, le=60000)
    output_format: Output = "folder"
    default_target_subdir: str = ""

    @field_validator("default_target_subdir")
    @classmethod
    def validate_target(cls, value):
        try:
            return directory(value)
        except Fault as exc:
            raise ValueError(exc.code) from exc

    @property
    def limit(self):
        return min(
            filter(bool, (self.download_limit_bps, self.channels.gallery.download_limit_bps)),
            default=0,
        )


class Entry(Model):
    request_key: str | None = Field(None, pattern=r"^[A-Za-z0-9_.:-]{1,128}$")
    url: str | None = Field(None, max_length=2048)
    account_id: int | None = Field(None, gt=0, lt=2**63)
    mode: Literal["all", "range", "incremental"] = "all"
    start: str | None = None
    end: str | None = None
    timezone: str = "Asia/Shanghai"
    media: list[Media] | None = Field(None, min_length=1, max_length=3)
    auth: Literal["public", "cookie"] | None = None
    target_subdir: str | None = None
    output_format: Output | None = None


def directory(value):
    value = value or ""
    if value:
        require(
            len(value.encode()) <= 240
            and all(
                re.fullmatch(r"[\w-][\w .-]{0,59}", part) and not part.endswith((" ", "."))
                for part in value.split("/")
            ),
            "invalid_directory",
        )
    return value


def identify(value):
    value = (value or "").strip()
    require(
        value.startswith("https://") and not re.search(r"[\s\\\x00-\x1f]", value), "unsupported_url"
    )
    try:
        u = urlsplit(value)
    except ValueError:
        raise Fault("unsupported_url") from None
    host = u.netloc.lower()
    path = u.path.rstrip("/")
    if host in ("artstation.com", "www.artstation.com"):
        if re.fullmatch(r"/artwork/[A-Za-z0-9_]{1,64}", path):
            return "artstation", "project", "https://www.artstation.com" + path, None
        if re.fullmatch(r"/[a-zA-Z0-9_-]{1,50}/albums/[0-9]{1,20}", path):
            return "artstation", "album", "https://www.artstation.com" + path, None
    if host in ("x.com", "www.x.com", "twitter.com", "www.twitter.com"):
        m = re.fullmatch(r"/([A-Za-z0-9_]{1,15})(?:/media|/status/([0-9]{1,22}))?", path)
        if m and m[1].lower() not in (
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
            name = m[1].lower()
            if m[2]:
                return "x", "post", f"https://x.com/{name}/status/{m[2]}", name
            return "x", "account", f"https://x.com/{name}/media", name
    raise Fault("unsupported_url")


def bounds(entry):
    if entry.mode != "range":
        require(entry.start is None and entry.end is None, "unexpected_range")
        return None, None
    require(entry.start and entry.end, "invalid_range")
    try:
        zone = ZoneInfo(entry.timezone)

        def parse(value, last):
            if re.fullmatch(r"\d{4}-\d\d-\d\d", value):
                day = date.fromisoformat(value) + timedelta(days=last)
                return datetime.combine(day, datetime.min.time(), zone).timestamp()
            dt = datetime.fromisoformat(value)
            if dt.tzinfo is None:
                # Require explicit offsets for ambiguous or nonexistent wall times.
                dt = dt.replace(tzinfo=zone)
                require(dt.utcoffset() == dt.replace(fold=1).utcoffset(), "ambiguous_time")
            return dt.astimezone(UTC).timestamp()

        start, end = parse(entry.start, 0), parse(entry.end, 1)
    except (ZoneInfoNotFoundError, ValueError, OverflowError, OSError):
        raise Fault("invalid_range") from None
    require(start < end, "invalid_range")
    return start, end
