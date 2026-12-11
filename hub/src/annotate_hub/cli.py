"""`annotate-hub` command line entry point."""

from __future__ import annotations

import argparse
import os
import secrets
import sys
from pathlib import Path

DEFAULT_TOKEN_FILE = "~/.config/annotate-hub/token"
DEFAULT_DATA_DIR = "~/.local/share/annotate-hub"


def load_or_create_token(path: Path) -> str:
    """Read the token file, or create it (32 random bytes, urlsafe base64; file 0600, dir 0700)."""
    if path.exists():
        token = path.read_text().strip()
        if not token:
            sys.exit(f"annotate-hub: token file {path} is empty")
        return token
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    token = secrets.token_urlsafe(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(token + "\n")
    print(f"annotate-hub: generated a new token in {path}", flush=True)
    return token


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    env = os.environ.get
    p = argparse.ArgumentParser(prog="annotate-hub", description="Annotate Anything hub (REST + MCP + inbox).")
    p.add_argument("--host", default=env("ANNOTATE_HUB_HOST", "127.0.0.1"),
                   help="bind address (default 127.0.0.1; env ANNOTATE_HUB_HOST)")
    p.add_argument("--port", type=int, default=int(env("ANNOTATE_HUB_PORT", "4477")),
                   help="port (default 4477; env ANNOTATE_HUB_PORT)")
    p.add_argument("--data-dir", default=env("ANNOTATE_HUB_DATA_DIR", DEFAULT_DATA_DIR),
                   help=f"database and screenshots (default {DEFAULT_DATA_DIR}; env ANNOTATE_HUB_DATA_DIR)")
    p.add_argument("--token-file", default=env("ANNOTATE_HUB_TOKEN_FILE", DEFAULT_TOKEN_FILE),
                   help=f"bearer token file (default {DEFAULT_TOKEN_FILE}; env ANNOTATE_HUB_TOKEN_FILE)")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    import uvicorn

    from .app import create_app

    args = parse_args(argv)
    token_file = Path(args.token_file).expanduser()
    data_dir = Path(args.data_dir).expanduser()
    token = load_or_create_token(token_file)
    data_dir.mkdir(parents=True, exist_ok=True)
    print(f"annotate-hub: token file {token_file}", flush=True)
    print(f"annotate-hub: data dir {data_dir}", flush=True)
    print(f"annotate-hub: http://{args.host}:{args.port}/  MCP http://{args.host}:{args.port}/mcp", flush=True)
    uvicorn.run(create_app(data_dir, token), host=args.host, port=args.port, log_level="info")
