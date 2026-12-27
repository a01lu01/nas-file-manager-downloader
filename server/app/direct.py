"""One raw HTTP stream, durable offsets, no cookies, no ambient configuration."""

import os
import re
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urljoin

import requests

from . import engine, links, storage
from .db import transition
from .integrity import sha256_file
from .models import Fault, digest, require

REDIRECTS = (301, 302, 303, 307, 308)
HTML = (
    b"<!doctype html",
    b"<html",
    b"<head",
    b"<body",
    b"#extm3u",
    b"<mpd",
    b"<metalink",
)


def inspect_content(response, prefix):
    mime = response.headers.get("Content-Type", "").partition(";")[0].strip().lower()
    require(
        mime
        not in (
            "text/html",
            "application/xhtml+xml",
            "application/dash+xml",
            "application/vnd.apple.mpegurl",
            "application/x-mpegurl",
            "application/metalink+xml",
            "application/metalink4+xml",
            "application/x-bittorrent",
            "audio/x-mpegurl",
        ),
        "not_direct_file",
    )
    data = prefix.removeprefix(b"\xef\xbb\xbf").lstrip().lower()
    require(
        not data.startswith(HTML)
        and not (data.startswith(b"<?xml") and (b"<mpd" in data or b"<metalink" in data)),
        "not_direct_file",
    )


@contextmanager
def open_stream(job, f):
    url = links.load(job.store, f["source"])
    headers = {"Accept-Encoding": "identity", "User-Agent": "NFM-Downloader/0.2"}
    if f["written"]:
        require(
            f["resume_support"] == "supported" and f["etag"] and f["resource"],
            "restart_required",
        )
        headers.update({"Range": f"bytes={f['written']}-", "If-Range": f["etag"]})
    # Use the adapter directly. Session.get may consume redirect bodies and persist Set-Cookie.
    adapter = requests.adapters.HTTPAdapter(max_retries=0)
    try:
        for hop in range(6):
            with job.tx(False):
                pass
            u = links.check_url(url, job.cfg.channels.files.allow_http)
            request = requests.Request("GET", url, headers=headers).prepare()
            prepared = links.check_url(request.url, job.cfg.channels.files.allow_http)
            require(
                u.netloc.lower() == prepared.netloc.lower() and u.scheme == prepared.scheme,
                "blocked_destination",
            )
            with engine.direct_send(
                adapter, request, 443 if u.scheme == "https" else 80
            ) as response:
                code = response.status_code
                if code in REDIRECTS:
                    target = response.headers.get("Location", "")
                    require(
                        hop < 5 and target and not re.search(r"[\x00-\x20\\]", target),
                        "blocked_redirect",
                    )
                    url = urljoin(request.url, target)
                    nxt = links.check_url(url, job.cfg.channels.files.allow_http)
                    require(u.scheme != "https" or nxt.scheme == "https", "blocked_redirect")
                    continue
                if code in (401, 403):
                    raise Fault("source_unavailable")
                if f["written"] and code in (200, 416):
                    raise Fault("restart_required")
                if code not in (200, 206):
                    engine.status_error(response, False)
                yield response, request.url
                return
    finally:
        adapter.close()


def describe(response, url, f):
    h = response.headers
    require(
        h.get("Content-Encoding", "identity").lower() == "identity",
        "unexpected_response",
    )
    length = h.get("Content-Length")
    chunked = h.get("Transfer-Encoding", "").lower()
    require(
        chunked in ("", "chunked") and not (chunked and length is not None),
        "unexpected_response",
    )
    if length is not None:
        require(re.fullmatch("[0-9]{1,18}", length), "unexpected_response")
        length = int(length)
    tag = h.get("ETag", "")
    strong = tag if re.fullmatch(r'"[\x21\x23-\x7e]{0,512}"', tag) else None
    resource = digest(url)
    if f["written"]:
        match = re.fullmatch(
            r"bytes ([0-9]{1,18})-([0-9]{1,18})/([0-9]{1,18})",
            h.get("Content-Range", ""),
        )
        require(
            response.status_code == 206
            and match
            and strong
            and strong == f["etag"]
            and resource == f["resource"],
            "restart_required",
        )
        start, end, total = map(int, match.groups())
        require(
            start == f["written"]
            and total == f["total"]
            and end == total - 1
            and start <= end
            and (length == total - start or length is None and chunked),
            "restart_required",
        )
    else:
        require(
            response.status_code == 200 and "Content-Range" not in h,
            "unexpected_status",
        )
        require(length is not None or chunked or f["expected_sha256"], "unframed_response")
        total = length
    inspect_content(response, b"")
    return total, strong, resource


def checkpoint(job, stream, complete=False):
    stream.flush()
    os.fsync(stream.fileno())
    with job.tx() as db:
        db.execute(
            "UPDATE file_transfers SET written=?,complete=? WHERE task=?",
            (stream.tell(), complete, job.tid),
        )
    job.progress(True)


def transfer(job, f, path):
    offset = f["written"]
    with open_stream(job, f) as (response, url):
        total, tag, resource = describe(response, url, f)
        filename = f["filename"] or links.choose_name(
            f["requested"], response.headers.get("Content-Disposition"), url, job.tid
        )
        support = "supported" if tag and total is not None else "unsupported"
        needed = total - offset if total is not None else 0
        storage.check_disk(job.store, job.cfg, job.task["target"], needed, "files")
        job.budget.reserve(needed)
        with job.tx() as db:
            db.execute(
                """UPDATE file_transfers SET filename=?,total=?,etag=?,resource=?,resume_support=?
                WHERE task=?""",
                (filename, total, tag, resource, support, job.tid),
            )
        job.phase("downloading")
        job.sample = time.monotonic()
        read = getattr(response.raw, "read1", None) or response.raw.read
        with path.open("r+b" if path.exists() else "x+b") as stream:
            stream.seek(offset)
            stream.truncate()
            # Do not commit bytes for a partial 206 until the full range has arrived.
            last = offset
            saved_at = time.monotonic()
            prefix = bytearray()
            try:
                while True:
                    if (
                        total is not None
                        and stream.tell() == total
                        and isinstance(
                            response.raw, requests.packages.urllib3.response.HTTPResponse
                        )
                        and response.raw.length_remaining == 0
                    ):
                        break
                    if total is None:
                        job.budget.reserve(65536)
                    amount = job.budget.grant(
                        min(65536, max(1, total - stream.tell())) if total is not None else 65536
                    )
                    try:
                        data = read(amount)
                    except (ConnectionError, TimeoutError):
                        raise Fault("network") from None
                    job.budget.consumed(len(data))
                    if not data:
                        break
                    job.received += len(data)
                    require(
                        total is None or stream.tell() + len(data) <= total,
                        "unexpected_response",
                    )
                    if not offset and len(prefix) < 1024:
                        prefix.extend(data[: 1024 - len(prefix)])
                        inspect_content(response, bytes(prefix))
                    stream.write(data)
                    job.live_written = stream.tell()
                    job.budget.wrote(len(data))
                    job.progress()
                    # Preserve the final step until EOF, so a bad range never becomes a checkpoint.
                    if (
                        not offset
                        and stream.tell() != total
                        and (stream.tell() - last >= 4 * 1024**2 or time.monotonic() - saved_at > 1)
                    ):
                        checkpoint(job, stream)
                        last = stream.tell()
                        saved_at = time.monotonic()
                require(total is None or stream.tell() == total, "network")
            except Exception as exc:
                # Rejected 206 bytes count toward network traffic, never toward a durable offset.
                job.live_written = None
                if offset:
                    job.progress(True)
                if (
                    not offset
                    and stream.tell() > last
                    and (total is None or stream.tell() < total)
                    and (not isinstance(exc, Fault) or exc.code == "network")
                ):
                    checkpoint(job, stream)
                raise
            checkpoint(job, stream, True)
        job.budget.reserve(0)


def part_path(store, tid, f):
    return storage.safe(
        store, storage.stage(store, tid, "file") / ("transfer-" + str(f["revision"]))
    )


def reconcile_partial(store, tid, f):
    path = part_path(store, tid, f)
    if path.exists():
        require(path.is_file() and path.stat().st_size >= f["written"], "restart_required")
        if path.stat().st_size > f["written"]:
            with path.open("r+b") as stream:
                stream.truncate(f["written"])
                os.fsync(stream.fileno())
    else:
        require(not f["written"] and not f["complete"], "restart_required")
    return path


def run(job):
    storage.reconcile(job.store, job.tid)
    with job.tx(False) as db:
        f = db.execute("SELECT * FROM file_transfers WHERE task=?", (job.tid,)).fetchone()
        done = db.execute(
            "SELECT * FROM publications WHERE task=? AND state='done'", (job.tid,)
        ).fetchone()
    if done:
        path = storage.safe(job.store, done["path"])
        require(storage.intact(path, f["written"], f["sha256"]), "check_publication")
    else:
        path = reconcile_partial(job.store, job.tid, f)
        if not f["complete"]:
            transfer(job, f, path)
        job.phase("verifying")
        with job.tx(False) as db:
            f = db.execute("SELECT * FROM file_transfers WHERE task=?", (job.tid,)).fetchone()
        require(
            path.stat().st_size == f["written"] and f["total"] in (None, f["written"]),
            "restart_required",
        )
        checksum = sha256_file(path)
        require(not f["sha256"] or f["sha256"] == checksum, "restart_required")
        verified = (
            "calculated"
            if not f["expected_sha256"]
            else "matched"
            if f["expected_sha256"] == checksum
            else "mismatch"
        )
        with job.tx() as db:
            db.execute(
                "UPDATE file_transfers SET sha256=?,verification=?,total=written WHERE task=?",
                (checksum, verified, job.tid),
            )
        require(verified != "mismatch", "checksum_mismatch")
        parent = storage.safe(job.store, Path("files") / job.task["target"], True)
        name = Path(links.safe_name(f["filename"]))
        manifest = {
            "stage_part": "file",
            "files": [
                {
                    "name": path.name,
                    "item": "file",
                    "size": f["written"],
                    "hash": checksum,
                }
            ],
        }
        storage.publish_exclusive(job, "file", path, parent, name.stem, name.suffix, manifest)
    with job.tx() as db:
        db.execute(
            "UPDATE file_transfers SET source=NULL,etag=NULL,resource=NULL WHERE task=?",
            (job.tid,),
        )
        db.execute("UPDATE tasks SET phase='done' WHERE id=?", (job.tid,))
        transition(db, job.tid, "completed")
    if f["source"]:
        (job.store.sources / f["source"]).unlink(missing_ok=True)
