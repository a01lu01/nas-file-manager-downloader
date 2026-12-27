"""Run the real worker entry point with an offline HTTP adapter in a fresh process."""

import io
import json
import runpy
from unittest.mock import patch

import requests
from PIL import Image


def reply(self, request, **opts):
    content = b"x" * 262144
    if "/projects/" in request.url:
        content = json.dumps(
            {
                "title": "Fixture",
                "description": "",
                "created_at": "2023-03-05T12:01:00Z",
                "user": {"username": "fixture"},
                "assets": [
                    {
                        "id": 1,
                        "has_image": True,
                        "has_embedded_player": False,
                        "image_url": "https://cdna.artstation.com/p.png",
                    }
                ],
            }
        ).encode()
    elif "/users/" in request.url:
        content = b'{"username":"fixture"}'
    elif "cdna.artstation.com" in request.url:
        buf = io.BytesIO()
        Image.new("RGB", (5, 6), "blue").save(buf, "PNG")
        content = buf.getvalue()
    result = requests.Response()
    result.status_code = 200
    result.headers["Content-Length"] = str(len(content))
    result.url = request.url
    result.raw = io.BytesIO(content)
    return result


with patch.object(requests.adapters.HTTPAdapter, "send", reply):
    runpy.run_module("server.app.worker", run_name="__main__")
