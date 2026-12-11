import asyncio
import json
import time

import httpx
import pytest

from conftest import PNG_B64, annotation


def text_of(result):
    return "\n".join(c.text for c in result.content if c.type == "text")


async def test_mcp_round_trip(hub):
    """G3: REST batch -> MCP list/get (with image)/reply/set_status -> REST sees it."""
    ids = hub.post_batch([
        annotation(body="Button label is wrong"),
        annotation(kind="research", body="Is this chart accurate?", page_url="https://app.example.test:8443/reports",
                   target={"type": "element", "selector": ".chart", "tag": "canvas"},
                   screenshot_png_base64=PNG_B64),
    ], note="first pass").json()["annotation_ids"]
    plain_id, shot_id = ids

    async with hub.mcp() as s:
        tools = {t.name: t for t in (await s.list_tools()).tools}
        assert set(tools) >= {"list_projects", "list_annotations", "get_annotation", "reply",
                              "set_status", "wait_for_feedback"}
        assert "investigate and report back" in tools["list_annotations"].description

        listing = text_of(await s.call_tool("list_annotations", {}))
        assert plain_id in listing and shot_id in listing
        assert "/reports" in listing and "<canvas>" in listing and "[research/open]" in listing

        got = await s.call_tool("get_annotation", {"id": shot_id})
        assert not got.is_error
        images = [c for c in got.content if c.type == "image"]
        assert len(images) == 1 and images[0].mime_type == "image/png" and images[0].data == PNG_B64
        detail = json.loads(text_of(got))
        assert detail["id"] == shot_id and detail["target"]["selector"] == ".chart"
        assert detail["batch_note"] == "first pass"

        plain = await s.call_tool("get_annotation", {"id": plain_id})
        assert [c.type for c in plain.content] == ["text"]

        r = await s.call_tool("reply", {"id": plain_id, "body": "Renamed it to Save", "agent": "claude-code"})
        assert not r.is_error
        r = await s.call_tool("set_status", {"id": plain_id, "status": "resolved", "agent": "claude-code",
                                             "note": "Shipped in abc123"})
        assert not r.is_error and "resolved" in text_of(r)

        assert (await s.call_tool("get_annotation", {"id": "an_missing"})).is_error
        assert (await s.call_tool("set_status", {"id": plain_id, "status": "nope", "agent": "x"})).is_error

        projects = text_of(await s.call_tool("list_projects", {}))
        assert "open=1" in projects and "resolved=1" in projects

        open_only = text_of(await s.call_tool("list_annotations", {}))
        assert plain_id not in open_only
        assert plain_id in text_of(await s.call_tool("list_annotations", {"status": "all"}))

    detail = hub.client.get(f"/api/annotations/{plain_id}").json()
    assert detail["status"] == "resolved"
    assert [(m["role"], m["author"], m["body"]) for m in detail["messages"]] == [
        ("agent", "claude-code", "Renamed it to Save"),
        ("agent", "claude-code", "Shipped in abc123"),
    ]


async def test_wait_for_feedback_unblocks_on_new_batch(hub):
    """G4: a waiting agent gets the new annotation as soon as it is posted."""
    async with hub.mcp() as s:
        async def post_later():
            await asyncio.sleep(0.5)
            async with httpx.AsyncClient(base_url=hub.url, headers={"Authorization": f"Bearer {hub.token}"}) as c:
                r = await c.post("/api/batches", json={"annotations": [annotation(body="new feedback")]})
                return r.json()["annotation_ids"][0]

        started = time.monotonic()
        result, new_id = await asyncio.gather(
            s.call_tool("wait_for_feedback", {"timeout_seconds": 10}), post_later())
        elapsed = time.monotonic() - started
        assert elapsed < 3
        payload = json.loads(text_of(result))
        assert payload["timed_out"] is False
        assert [a["id"] for a in payload["annotations"]] == [new_id]
        assert payload["annotations"][0]["body"] == "new feedback"


async def test_wait_for_feedback_times_out(hub):
    async with hub.mcp() as s:
        started = time.monotonic()
        result = await s.call_tool("wait_for_feedback", {"timeout_seconds": 1})
        assert 0.9 < time.monotonic() - started < 3
        assert json.loads(text_of(result)) == {"timed_out": True}


async def test_wait_for_feedback_human_message_and_project_filter(hub):
    (aid,) = hub.post_batch([annotation(project="alpha")]).json()["annotation_ids"]
    async with hub.mcp() as s:
        async def act():
            await asyncio.sleep(0.3)
            async with httpx.AsyncClient(base_url=hub.url, headers={"Authorization": f"Bearer {hub.token}"}) as c:
                # ignored: other project, and an agent message
                await c.post("/api/batches", json={"annotations": [annotation(project="beta")]})
                await c.post(f"/api/annotations/{aid}/messages", json={"body": "bot", "role": "agent"})
                await asyncio.sleep(0.3)
                await c.post(f"/api/annotations/{aid}/messages", json={"body": "please also check mobile"})

        result, _ = await asyncio.gather(
            s.call_tool("wait_for_feedback", {"project": "alpha", "timeout_seconds": 10}), act())
        payload = json.loads(text_of(result))
        assert payload["annotations"] == []
        assert [(m["annotation_id"], m["body"], m["role"]) for m in payload["messages"]] == [
            (aid, "please also check mobile", "human")]


async def test_mcp_rejects_wrong_token(hub):
    with pytest.raises(BaseException):
        async with hub.mcp(token="wrong"):
            pass


async def test_wait_for_feedback_sends_progress_heartbeats(hub, monkeypatch):
    from annotate_hub import mcp_server

    monkeypatch.setattr(mcp_server, "HEARTBEAT_SECONDS", 0.2)
    beats = []

    async def on_progress(progress, total, message):
        beats.append((progress, total))

    async with hub.mcp() as s:
        result = await s.call_tool("wait_for_feedback", {"timeout_seconds": 1}, progress_callback=on_progress)
    assert json.loads(text_of(result)) == {"timed_out": True}
    assert len(beats) >= 2 and all(total == 1 for _, total in beats)
