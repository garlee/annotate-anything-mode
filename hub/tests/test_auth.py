"""G2: every route except GET /health (and the data-free inbox shell) needs the bearer token."""

import httpx
import pytest

from conftest import annotation

INIT = {
    "jsonrpc": "2.0", "id": 1, "method": "initialize",
    "params": {"protocolVersion": "2025-06-18", "capabilities": {},
               "clientInfo": {"name": "t", "version": "0"}},
}
MCP_HEADERS = {"Accept": "application/json, text/event-stream"}


@pytest.mark.parametrize("auth", [None, "Bearer wrong-token", "wrong-scheme"])
def test_rejects_missing_or_wrong_token(hub, auth):
    headers = {"Authorization": auth} if auth else {}
    with httpx.Client(base_url=hub.url, timeout=10) as c:
        assert c.get("/api/annotations", headers=headers).status_code == 401
        r = c.post("/api/batches", json={"annotations": [annotation()]}, headers=headers)
        assert r.status_code == 401
        assert r.json() == {"error": "unauthorized"}
        assert c.post("/mcp", json=INIT, headers={**headers, **MCP_HEADERS}).status_code == 401
        assert c.get("/api/projects", headers=headers).status_code == 401
    # nothing got stored by the rejected POST
    assert hub.client.get("/api/annotations").json() == {"annotations": []}


def test_health_is_public(hub):
    r = httpx.get(hub.url + "/health")
    assert r.status_code == 200
    assert r.text == '{"ok": true, "version": "1"}'


def test_inbox_shell_is_public_and_has_no_data(hub):
    hub.post_batch([annotation(body="secret note text")])
    r = httpx.get(hub.url + "/")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/html")
    assert "secret note text" not in r.text


def test_correct_token_accepted_everywhere(hub):
    assert hub.client.get("/api/annotations").status_code == 200
    r = hub.client.post("/mcp", json=INIT, headers=MCP_HEADERS)
    assert r.status_code == 200


def test_cors_preflight_without_token(hub):
    r = httpx.options(hub.url + "/api/batches", headers={
        "Origin": "chrome-extension://abc", "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization, content-type"})
    assert r.status_code == 204
    assert r.headers["access-control-allow-origin"] == "*"
    assert "PATCH" in r.headers["access-control-allow-methods"]
    assert "Authorization" in r.headers["access-control-allow-headers"]
    # and normal responses carry the CORS header too
    assert hub.client.get("/api/projects").headers["access-control-allow-origin"] == "*"
