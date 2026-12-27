"""Built-in gallery-dl adapters. Network access stays with the common transport."""

import json
import re
import time
from dataclasses import dataclass
from datetime import UTC, datetime

from gallery_dl.extractor.message import Message

from .models import Fault, require


@dataclass(frozen=True)
class MediaFile:
    key: str
    post: str
    author: str
    published: float
    kind: str
    ordinal: int
    urls: tuple[str, ...]

    @property
    def day(self):
        return datetime.fromtimestamp(self.published, UTC).strftime("%Y%m%d")


def numeric(value):
    result = str(value)
    require(re.fullmatch(r"[0-9]{1,24}", result), "invalid_identifier")
    return result


def artstation(gallery, extr):
    if gallery.task["kind"] == "album":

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
                gallery.job.page(None)
                if len(seen) == total:
                    break
                require(len(seen) < total, "incomplete_scan")
                page += 1

        extr.projects = pages
    count = 0
    for kind, url, data in extr:
        if kind == Message.Directory:
            gallery.title = str(data.get("album", {}).get("title") or data["title"])
            if not count and gallery.task["kind"] == "project":
                gallery.job.expect_items(data.get("count"))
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
    if gallery.task["kind"] == "project":
        gallery.job.page(None)
    require(count, "empty_gallery")
    gallery.completed = True


def twitter(gallery, extr):
    account = gallery.task["kind"] == "account"
    selected = json.loads(gallery.task["media"])
    original = extr._update_cursor
    seen = {gallery.job.cursor} if gallery.job.cursor else set()

    def cursor(value):
        require(not value or value not in seen, "incomplete_scan")
        seen.add(value)
        require(not gallery.warnings.failed, "incomplete_scan")
        gallery.completed = value is None
        gallery.job.page(value)
        return original(value)

    extr._update_cursor = cursor
    # Retain the site's stable media ID before gallery-dl flattens the post.
    extract = extr._extract_files

    def files(legacy, tweet):
        result = extract(legacy, tweet)
        entities = legacy.get("extended_entities", {}).get("media", [])
        require(len(result) == len(entities), "missing_media")
        if not account and result:
            result[0]["nfm_count"] = sum(f["type"] in selected for f in result)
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
            instructions = data["data"]["user"]["result"]["timeline"]["timeline"]["instructions"]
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
            gallery.author = numeric(extr._user_obj["rest_id"])
            if author != gallery.author:
                continue
        elif post != gallery.task["url"].split("/")[-1]:
            continue
        date = data["date"]
        when = (date if date.tzinfo else date.replace(tzinfo=UTC)).timestamp()
        item = MediaFile(
            post + "_" + data["nfm_id"],
            post,
            author,
            when,
            data["type"],
            int(data["num"]),
            (url,),
        )
        if not account and not found:
            gallery.title = f"{gallery.task['handle']}_{item.day}_{post}"
            if data.get("nfm_count"):
                gallery.job.expect_items(data["nfm_count"])
        found = True
        yield item
    if account:
        gallery.author = numeric(extr._user_obj["rest_id"])
        require(gallery.completed, "incomplete_scan")
    else:
        require(found, "empty_gallery")
        gallery.job.page(None)
        gallery.completed = True
