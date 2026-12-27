"""Public image candidates. Only isolated acceptance tests register unverified sites."""

import hashlib
import re
from urllib.parse import urlsplit

from .extractors import MediaFile
from .models import Fault, require
from .sites import Site, Transport


def behance_path(path):
    match = re.fullmatch(r"/gallery/([1-9]\d{0,19})(?:/[^/]+)?", path, re.ASCII)
    if match:
        return "project", "https://www.behance.net/gallery/" + match[1], None


def bilibili_path(path):
    match = re.fullmatch(r"/(?:opus/)?([1-9][0-9]{0,23})", path)
    if match:
        return "post", "https://www.bilibili.com/opus/" + match[1], None


def imgur_path(path):
    match = re.fullmatch(r"/(a/)?([A-Za-z0-9]{5}(?:[A-Za-z0-9]{2})?)", path)
    if match and match[2].lower() not in (
        "gallery",
        "about",
        "login",
        "terms",
        "rules",
        "stats",
        "upload",
        "search",
        "privacy",
        "signin",
        "account",
        "removed",
    ):
        return ("album" if match[1] else "post"), "https://imgur.com" + path, None


def behance(gallery, extr):
    data = extr.get_gallery_data()
    require(str(data["id"]) == extr.groups[0], "source_changed")
    gallery.title = data["name"]
    extr.modules = {"image", "mediacollection"}
    expected = 0
    for module in data["modules"]:
        kind = module["__typename"]
        if kind == "ImageModule":
            expected += 1
        elif kind == "MediaCollectionModule":
            expected += len(module["components"])
        else:
            gallery.job.exclude("embedded" if kind in ("VideoModule", "EmbedModule") else "other")
    images = extr.get_images(data)
    require(len(images) == expected, "missing_media")
    for url, _ in images:
        yield url, None


def bilibili(gallery, extr):
    article = extr.api.article(extr.groups[0])
    top = []
    body = []
    for module in article["detail"]["modules"]:
        if "module_blocked" in module:
            raise Fault("access_denied")
        if "module_title" in module:
            gallery.title = module["module_title"]["text"] or gallery.title
        if "module_top" in module:
            display = module["module_top"]["display"]
            if "album" in display:
                top.extend(display["album"]["pics"])
        if "module_content" in module:
            for paragraph in module["module_content"]["paragraphs"]:
                if "pic" in paragraph:
                    body.extend(paragraph["pic"]["pics"])
    for pic in (*top, *body):
        if pic.get("live_url"):
            gallery.job.exclude("live_video")
        url = pic["url"]
        yield "https:" + url if url.startswith("//") else url, None


def imgur(gallery, extr):
    album = gallery.task["kind"] == "album"
    data = extr.api.album(extr.key) if album else extr.api.image(extr.key)
    require(data.get("id") == extr.key, "source_changed")
    images = data["media"]
    require(
        (album and data.get("media_count", len(images)) == len(images))
        or (not album and len(images) == 1),
        "missing_media",
    )
    gallery.title = data.get("title") or extr.key
    for image in images:
        ident = image["id"]
        require(re.fullmatch("[A-Za-z0-9]{5}(?:[A-Za-z0-9]{2})?", ident), "invalid_identifier")
        require(not image.get("is_deleted") and ident != "removed", "missing_media")
        if not album:
            require(ident == extr.key, "source_changed")
        if image["is_animated"] or image["ext"] in ("mp4", "webm"):
            gallery.job.exclude("animated")
            continue
        ext = image["ext"]
        require(ext in ("png", "jpeg", "jpg", "webp", "gif", "avif"), "unsupported_image")
        yield f"https://i.imgur.com/{ident}.{'jpg' if ext == 'jpeg' else ext}", ident


def image_adapter(extract):
    def run(gallery, extr):
        def abort_wait(*args, **kwargs):
            raise Fault("rate_limited")

        extr.wait = abort_wait
        for ordinal, (url, ident) in enumerate(extract(gallery, extr), 1):
            require(url and urlsplit(url).path, "missing_media")
            # Strip ephemeral query strings, preserve case. Do not use upstream text as a path.
            key = ident or hashlib.sha256(urlsplit(url).path.encode()).hexdigest()[:32]
            yield MediaFile(key, "gallery", "", 0, "photo", ordinal, (url,))
        gallery.job.page(None)
        gallery.completed = True

    return run


def imgur_response(response, prefix):
    require(urlsplit(response.url).path.lower() != "/removed.png", "missing_media")
    if response.headers.get("X-Ratelimit-ClientRemaining") == "0" and b"capacity" in prefix.lower():
        raise Fault("quota_exceeded")


CANDIDATES = (
    Site(
        key="behance",
        label="Behance",
        input_hosts=("www.behance.net",),
        recognize=behance_path,
        category="behance",
        extractors=(("project", "gallery"),),
        extract=image_adapter(behance),
        media=("photo",),
        transport=Transport(metadata=("www.behance.net",), media=("mir-s3-cdn-cf.behance.net",)),
    ),
    Site(
        key="bilibili",
        label="哔哩哔哩",
        input_hosts=("www.bilibili.com", "t.bilibili.com"),
        recognize=bilibili_path,
        host_path=lambda host, path: path.startswith("/opus/") == (host == "www.bilibili.com"),
        category="bilibili",
        extractors=(("post", "article"),),
        extract=image_adapter(bilibili),
        media=("photo",),
        transport=Transport(
            metadata=("www.bilibili.com",), media=tuple(f"i{i}.hdslb.com" for i in range(4))
        ),
    ),
    Site(
        key="imgur",
        label="Imgur",
        input_hosts=("imgur.com",),
        recognize=imgur_path,
        category="imgur",
        extractors=(("post", "image"), ("album", "album")),
        extract=image_adapter(imgur),
        media=("photo",),
        transport=Transport(metadata=("api.imgur.com",), media=("i.imgur.com",)),
        validate_media=imgur_response,
        client_id_host="api.imgur.com",
    ),
)
