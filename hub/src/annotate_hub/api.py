"""REST handlers for the extension and the inbox page."""

from __future__ import annotations

import base64
import binascii
import json
from typing import Any
from urllib.parse import urlsplit

from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response
from starlette.routing import Route

from .store import KINDS, ROLES, STATUSES

API_VERSION = "1"
MAX_BODY_BYTES = 30 * 1024 * 1024
MAX_NOTE_CHARS = 20000
MAX_URL_CHARS = 32768
MAX_TITLE_CHARS = 2000
MAX_NAME_CHARS = 200
MAX_TARGET_BYTES = 50 * 1024
MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024
MAX_BATCH = 100
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


class Invalid(Exception):
    def __init__(self, message: str, index: int | None = None, status: int = 400):
        super().__init__(message)
        self.message = message
        self.index = index
        self.status = status


def error(status: int, message: str, **extra: Any) -> JSONResponse:
    return JSONResponse({"error": message, **extra}, status_code=status)


async def read_json(request: Request) -> Any:
    ctype = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if ctype != "application/json":
        raise Invalid("content type must be application/json", status=415)
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > MAX_BODY_BYTES:
            raise Invalid("request body too large", status=413)
        chunks.append(chunk)
    try:
        return json.loads(b"".join(chunks) or b"null")
    except (ValueError, UnicodeDecodeError):
        raise Invalid("body is not valid JSON") from None


# --- field validators -----------------------------------------------------


def text(
    value: Any, name: str, *, required: bool = True, max_len: int = MAX_NOTE_CHARS, truncate: bool = False
) -> str | None:
    if value is None and not required:
        return None
    if not isinstance(value, str):
        raise Invalid(f"{name} must be a string")
    if not value.strip():
        if required:
            raise Invalid(f"{name} must not be empty")
        return None
    if len(value) > max_len:
        if truncate:
            return value[:max_len]
        raise Invalid(f"{name} is longer than {max_len} characters")
    return value


def choice(value: Any, name: str, options: tuple[str, ...]) -> str:
    if value not in options:
        raise Invalid(f"{name} must be one of {', '.join(options)}")
    return value


def agent_name(value: Any) -> str:
    """Required, non-empty agent name for MCP tools (stripped, at most 200 characters)."""
    if not isinstance(value, str) or not value.strip():
        raise Invalid("agent must be a non-empty string")
    name = value.strip()
    if len(name) > MAX_NAME_CHARS:
        raise Invalid(f"agent is longer than {MAX_NAME_CHARS} characters")
    return name


def origin_of(url: Any) -> str:
    if isinstance(url, str) and len(url) > MAX_URL_CHARS:
        raise Invalid("page_url too long")
    if not isinstance(url, str):
        raise Invalid("page_url must be an http(s) URL")
    parts = urlsplit(url)
    if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
        raise Invalid("page_url must be an http(s) URL")
    return f"{parts.scheme.lower()}://{parts.netloc.lower()}"


def screenshot(value: Any) -> bytes | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise Invalid("screenshot_png_base64 must be a base64 string")
    if value.startswith("data:"):  # tolerate a data URL from captureVisibleTab/canvas
        value = value.partition(",")[2]
    if len(value) > MAX_SCREENSHOT_BYTES * 4 // 3 + 8:
        raise Invalid("screenshot is larger than 8 MB")
    try:
        data = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise Invalid("screenshot_png_base64 is not valid base64") from None
    if len(data) > MAX_SCREENSHOT_BYTES:
        raise Invalid("screenshot is larger than 8 MB")
    if not data.startswith(PNG_SIGNATURE):
        raise Invalid("screenshot is not a PNG")
    return data


def validate_annotation(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise Invalid("annotation must be an object")
    target = raw.get("target")
    if not isinstance(target, dict):
        raise Invalid("target must be an object")
    if len(json.dumps(target, separators=(",", ":"))) > MAX_TARGET_BYTES:
        raise Invalid("target is larger than 50 KB")
    return {
        "kind": choice(raw.get("kind"), "kind", KINDS),
        "body": text(raw.get("body"), "body"),
        "page_url": raw.get("page_url"),
        "origin": origin_of(raw.get("page_url")),
        "page_title": text(raw.get("page_title"), "page_title", required=False, max_len=MAX_TITLE_CHARS, truncate=True),
        "project": text(raw.get("project"), "project", required=False, max_len=MAX_NAME_CHARS, truncate=True),
        "target": target,
        "screenshot": screenshot(raw.get("screenshot_png_base64")),
    }


def parse_statuses(value: str) -> list[str]:
    statuses = [s.strip() for s in value.split(",") if s.strip()]
    for s in statuses:
        choice(s, "status", STATUSES)
    return statuses


# --- handlers -------------------------------------------------------------


async def health(request: Request) -> Response:
    # json.dumps spacing, so the body reads exactly {"ok": true, "version": "1"}.
    return Response(json.dumps({"ok": True, "version": API_VERSION}), media_type="application/json")


async def inbox(request: Request) -> Response:
    return FileResponse(
        request.app.state.static_dir / "inbox.html",
        media_type="text/html",
        headers={"Content-Security-Policy": "frame-ancestors 'none'", "X-Frame-Options": "DENY"},
    )


async def create_batch(request: Request) -> Response:
    hub = request.app.state.hub
    payload = await read_json(request)
    if not isinstance(payload, dict):
        raise Invalid("body must be an object")
    note = text(payload.get("note"), "note", required=False)
    author = text(payload.get("author"), "author", required=False, max_len=MAX_NAME_CHARS, truncate=True) or "gar"
    raw_items = payload.get("annotations")
    if not isinstance(raw_items, list) or not 1 <= len(raw_items) <= MAX_BATCH:
        raise Invalid(f"annotations must be a list of 1..{MAX_BATCH} items")
    # Validate every item before storing anything: the batch is all-or-nothing.
    items = []
    for index, raw in enumerate(raw_items):
        try:
            items.append(validate_annotation(raw))
        except Invalid as e:
            e.index = index
            raise
    batch_id, created = hub.store.create_batch(note, author, items)
    await hub.feedback.publish([("annotation", a["id"], a["project"], None) for a in created])
    return JSONResponse({"batch_id": batch_id, "annotation_ids": [a["id"] for a in created]}, status_code=201)


async def list_annotations(request: Request) -> Response:
    q = request.query_params
    try:
        limit = int(q.get("limit") or 200)
    except ValueError:
        raise Invalid("limit must be an integer") from None
    statuses = parse_statuses(q["status"]) if q.get("status") else None
    if q.get("kind"):
        choice(q["kind"], "kind", KINDS)
    rows = request.app.state.hub.store.list_annotations(
        project=q.get("project") or None,
        origin=q.get("origin") or None,
        page_url=q.get("page_url") or None,
        statuses=statuses,
        kind=q.get("kind") or None,
        batch_id=q.get("batch_id") or None,
        limit=max(1, min(limit, 1000)),
    )
    return JSONResponse({"annotations": rows})


async def get_annotation(request: Request) -> Response:
    store = request.app.state.hub.store
    ann = store.get_annotation(request.path_params["id"])
    if ann is None:
        return error(404, "annotation not found")
    ann["messages"] = store.get_messages(ann["id"])
    return JSONResponse(ann)


async def get_screenshot(request: Request) -> Response:
    store = request.app.state.hub.store
    ann = store.get_annotation(request.path_params["id"])
    path = store.shot_path(request.path_params["id"])
    if ann is None or not ann["has_screenshot"] or not path.is_file():
        return error(404, "screenshot not found")
    return FileResponse(path, media_type="image/png")


async def patch_annotation(request: Request) -> Response:
    store = request.app.state.hub.store
    payload = await read_json(request)
    if not isinstance(payload, dict):
        raise Invalid("body must be an object")
    fields: dict[str, Any] = {}
    if "status" in payload:
        fields["status"] = choice(payload["status"], "status", STATUSES)
    if "kind" in payload:
        fields["kind"] = choice(payload["kind"], "kind", KINDS)
    if "body" in payload:
        fields["body"] = text(payload["body"], "body")
    if not fields:
        raise Invalid("nothing to update: send status, kind or body")
    ann = store.update_annotation(request.path_params["id"], fields)
    if ann is None:
        return error(404, "annotation not found")
    return JSONResponse(ann)


async def post_message(request: Request) -> Response:
    hub = request.app.state.hub
    payload = await read_json(request)
    if not isinstance(payload, dict):
        raise Invalid("body must be an object")
    body = text(payload.get("body"), "body")
    role = choice(payload.get("role", "human"), "role", ROLES)
    default_author = "gar" if role == "human" else "agent"
    author = text(payload.get("author"), "author", required=False, max_len=MAX_NAME_CHARS, truncate=True) or default_author
    msg = hub.store.add_message(request.path_params["id"], body, author, role)
    if msg is None:
        return error(404, "annotation not found")
    if role == "human":
        ann = hub.store.get_annotation(msg["annotation_id"])
        await hub.feedback.publish([("message", ann["id"], ann["project"], msg["id"])])
    return JSONResponse(msg, status_code=201)


async def get_projects(request: Request) -> Response:
    return JSONResponse({"projects": request.app.state.hub.store.list_project_map()})


async def put_project(request: Request) -> Response:
    payload = await read_json(request)
    if not isinstance(payload, dict):
        raise Invalid("body must be an object")
    origin = payload.get("origin")
    if not isinstance(origin, str) or origin_of(origin) != origin.rstrip("/").lower():
        raise Invalid("origin must look like https://host[:port]")
    origin = origin_of(origin)
    project = text(payload.get("project"), "project", required=False, max_len=200)
    request.app.state.hub.store.set_project(origin, project)
    return JSONResponse({"origin": origin, "project": project})


async def invalid_handler(request: Request, exc: Exception) -> Response:
    assert isinstance(exc, Invalid)
    extra = {"index": exc.index} if exc.index is not None else {}
    return error(exc.status, exc.message, **extra)


routes = [
    Route("/health", health, methods=["GET"]),
    Route("/", inbox, methods=["GET"]),
    Route("/api/batches", create_batch, methods=["POST"]),
    Route("/api/annotations", list_annotations, methods=["GET"]),
    Route("/api/annotations/{id}", get_annotation, methods=["GET"]),
    Route("/api/annotations/{id}", patch_annotation, methods=["PATCH"]),
    Route("/api/annotations/{id}/screenshot", get_screenshot, methods=["GET"]),
    Route("/api/annotations/{id}/messages", post_message, methods=["POST"]),
    Route("/api/projects", get_projects, methods=["GET"]),
    Route("/api/projects", put_project, methods=["PUT"]),
]
