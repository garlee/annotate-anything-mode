"""ASGI app: REST + inbox routes, the MCP streamable-HTTP endpoint at /mcp, and one bearer-auth
middleware in front of everything except `GET /health`, `GET /` (the inbox shell, no data) and
CORS preflight."""

from __future__ import annotations

import contextlib
import hmac
import json
from dataclasses import dataclass, field
from pathlib import Path

from mcp.server.streamable_http_manager import StreamableHTTPASGIApp
from mcp.server.transport_security import TransportSecuritySettings
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.routing import Route
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from . import api
from .feedback import Feedback
from .mcp_server import build_mcp
from .store import Store

STATIC_DIR = Path(__file__).parent / "static"
PUBLIC = {("GET", "/health"), ("HEAD", "/health"), ("GET", "/"), ("HEAD", "/")}
CORS_HEADERS = [
    (b"access-control-allow-origin", b"*"),
    (b"access-control-allow-methods", b"GET, POST, PATCH, PUT"),
    (b"access-control-allow-headers", b"Authorization, Content-Type"),
    (b"access-control-max-age", b"600"),
]


@dataclass
class Hub:
    store: Store
    token: str
    feedback: Feedback = field(default_factory=Feedback)


class AuthMiddleware:
    """Bearer token gate (constant-time compare), CORS headers, the 30 MB request cap and the
    JSON-only content type rule (415), for REST and /mcp alike."""

    def __init__(self, app: ASGIApp, token: str):
        self.app = app
        self.expected = f"Bearer {token}".encode()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = dict(scope["headers"])
        method = scope["method"]

        async def send_cors(message: Message) -> None:
            if message["type"] == "http.response.start":
                message = {**message, "headers": [*message.get("headers", []), *CORS_HEADERS]}
            await send(message)

        if method == "OPTIONS" and b"access-control-request-method" in headers:
            await _respond(send_cors, 204, None)
            return
        length = headers.get(b"content-length", b"0")
        if length.isdigit() and int(length) > api.MAX_BODY_BYTES:
            await _respond(send_cors, 413, {"error": "request body too large"})
            return
        if (method, scope["path"]) not in PUBLIC:
            supplied = headers.get(b"authorization", b"")
            if not hmac.compare_digest(supplied, self.expected):
                await _respond(send_cors, 401, {"error": "unauthorized"}, [(b"www-authenticate", b"Bearer")])
                return
        if method in ("POST", "PUT", "PATCH"):
            ctype = headers.get(b"content-type", b"").split(b";")[0].strip().lower()
            if ctype != b"application/json":
                await _respond(send_cors, 415, {"error": "content type must be application/json"})
                return
        await self.app(scope, receive, send_cors)


async def _respond(send: Send, status: int, body: dict | None, extra: list | None = None) -> None:
    data = json.dumps(body).encode() if body is not None else b""
    headers = [(b"content-length", str(len(data)).encode()), *(extra or [])]
    if body is not None:
        headers.append((b"content-type", b"application/json"))
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": data})


def create_app(data_dir: Path, token: str) -> Starlette:
    hub = Hub(store=Store(data_dir), token=token)
    mcp = build_mcp(hub)
    # Stateless: every POST gets a fresh transport, so any number of agents can connect and a
    # long wait_for_feedback only holds its own request open. Host/Origin DNS-rebinding checks
    # are off because the hub is reached through `tailscale serve` under its tailnet hostname;
    # the bearer token (which a rebinding page cannot know) is the gate.
    # Called for its side effect of creating the session manager; we mount its ASGI handler ourselves.
    mcp.streamable_http_app(
        streamable_http_path="/mcp",
        stateless_http=True,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
    session_manager = mcp.session_manager

    @contextlib.asynccontextmanager
    async def lifespan(app: Starlette):
        async with session_manager.run():
            try:
                yield
            finally:
                hub.store.close()

    app = Starlette(
        routes=[*api.routes, Route("/mcp", StreamableHTTPASGIApp(session_manager))],
        exception_handlers={api.Invalid: api.invalid_handler},
        middleware=[Middleware(AuthMiddleware, token=token)],
        lifespan=lifespan,
    )
    app.state.hub = hub
    app.state.static_dir = STATIC_DIR
    return app
