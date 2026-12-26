"""Serve only the built UI. The API namespace never falls back to a document."""

from pathlib import Path

from fastapi import HTTPException, Request
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.staticfiles import StaticFiles

DIST = Path(__file__).resolve().parents[2] / "web" / "dist"


def is_api(path):
    return path == "/api" or path.startswith("/api/")


def mount_web(app, dist):
    dist = Path(dist)
    if not (dist / "index.html").is_file():
        return
    static = StaticFiles(directory=dist)

    @app.api_route("/{path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    async def document(request: Request, path: str):
        parts = path.split("/")
        if (
            is_api(request.scope["path"])
            or "\\" in path
            or "\0" in path
            or any(part.startswith(".") for part in parts)
        ):
            raise HTTPException(404)
        try:
            return await static.get_response(path or "index.html", request.scope)
        except StarletteHTTPException as exc:
            # A missing asset must stay a 404, never HTML with a JavaScript URL.
            if exc.status_code != 404 or parts[0] in ("assets", "static") or "." in parts[-1]:
                raise
            return await static.get_response("index.html", request.scope)
