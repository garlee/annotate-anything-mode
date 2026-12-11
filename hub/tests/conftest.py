import base64
import socket
import struct
import threading
import time
import zlib
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path

import httpx
import pytest
import uvicorn
from mcp.client.session import ClientSession
from mcp.client.streamable_http import streamable_http_client
from mcp.shared._httpx_utils import create_mcp_http_client

from annotate_hub.app import create_app

TOKEN = "test-token-" + "x" * 32


def tiny_png() -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00\xff\x00\x00")
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


PNG = tiny_png()
PNG_B64 = base64.b64encode(PNG).decode()


def annotation(**over):
    item = {
        "kind": "fix",
        "body": "Make this button blue",
        "page_url": "https://app.example.test:8443/settings?tab=1",
        "page_title": "Settings",
        "target": {"type": "element", "selector": "#save", "tag": "button", "text_snippet": "Save"},
    }
    item.update(over)
    return item


@dataclass
class RunningHub:
    url: str
    token: str
    data_dir: Path
    client: httpx.Client

    def post_batch(self, annotations, **extra):
        return self.client.post("/api/batches", json={"annotations": annotations, **extra})

    @asynccontextmanager
    async def mcp(self, token: str | None = None):
        headers = {"Authorization": f"Bearer {token or self.token}"}
        async with create_mcp_http_client(headers=headers) as http:
            async with streamable_http_client(self.url + "/mcp", http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    yield session


@pytest.fixture
def hub(tmp_path):
    data_dir = tmp_path / "data"
    app = create_app(data_dir, TOKEN)
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning", lifespan="on"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        assert time.monotonic() < deadline, "hub did not start"
        time.sleep(0.02)
    url = f"http://127.0.0.1:{port}"
    with httpx.Client(base_url=url, headers={"Authorization": f"Bearer {TOKEN}"}, timeout=10) as client:
        yield RunningHub(url, TOKEN, data_dir, client)
    server.should_exit = True
    thread.join(timeout=10)
    sock.close()
