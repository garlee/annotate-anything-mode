"""The `annotate-hub` MCP server: tools agents use to read the reviewer's annotations and reply."""

from __future__ import annotations

import base64
import json
import time
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp_types import ContentBlock, ImageContent, TextContent

from .api import Invalid, agent_name, choice, parse_statuses, text
from .store import KINDS, STATUSES

if TYPE_CHECKING:
    from .app import Hub

KIND_GUIDE = (
    "Each annotation has a `kind` that says what the reviewer wants: "
    "`fix` = change it; "
    "`question` = answer in the thread (reply), do not change code unless asked; "
    "`discuss` = talk it through in the thread before changing anything; "
    "`research` = investigate and report back in the thread before changing anything."
)

INSTRUCTIONS = (
    "Annotate Anything hub. The reviewer clicks or drags on pages of the web apps you build and leaves notes "
    "(annotations), sent in batches. Use list_annotations to see open feedback, get_annotation for the "
    "full target, thread and screenshot, reply to answer in the thread, and set_status to acknowledge or "
    "resolve. Pass your short agent name (claude-code, codex, vision, ...) as `agent`. " + KIND_GUIDE
)

HEARTBEAT_SECONDS = 15.0
MAX_WAIT_SECONDS = 600


def _page_path(url: str) -> str:
    parts = urlsplit(url)
    return (parts.path or "/") + (f"?{parts.query}" if parts.query else "")


def _target_summary(target: dict[str, Any]) -> str:
    ttype = target.get("type") or "?"
    if ttype == "area":
        rect = target.get("rect") or {}
        return f"area {rect.get('width', '?')}x{rect.get('height', '?')} at {rect.get('x', '?')},{rect.get('y', '?')}"
    if ttype == "page":
        return "whole page"
    tag = target.get("tag") or ""
    snippet = target.get("selected_text") if ttype == "text" else target.get("text_snippet")
    snippet = " ".join(str(snippet or "").split())[:80]
    label = f"<{tag}>" if tag else ttype
    return f'{label} "{snippet}"' if snippet else label


def _line(a: dict[str, Any]) -> str:
    body = " ".join(a["body"].split())[:300]
    return (
        f"{a['id']} [{a['kind']}/{a['status']}] project={a['project'] or '-'} "
        f"page={_page_path(a['page_url'])} target={_target_summary(a['target'])} "
        f"msgs={a.get('message_count', 0)} :: {body}"
    )


def build_mcp(hub: Hub) -> MCPServer:
    mcp = MCPServer("annotate-hub", instructions=INSTRUCTIONS)

    def checked(fn, *args, **kwargs):
        """Run a REST validator, surfacing its message as a tool error."""
        try:
            return fn(*args, **kwargs)
        except Invalid as e:
            raise ToolError(e.message) from None

    def need(ann_id: str) -> dict[str, Any]:
        ann = hub.store.get_annotation(ann_id)
        if ann is None:
            raise ToolError(f"unknown annotation id {ann_id!r}")
        return ann

    @mcp.tool(description="List projects with counts of open/acknowledged/resolved/wontfix annotations "
              "and the page origins mapped to each.", structured_output=False)
    async def list_projects() -> str:
        rows = hub.store.project_counts()
        if not rows:
            return "No projects or annotations yet."
        return "\n".join(
            f"{r['project'] or '(no project)'}: open={r['open']} acknowledged={r['acknowledged']} "
            f"resolved={r['resolved']} wontfix={r['wontfix']}"
            + (f" origins={','.join(r['origins'])}" if r["origins"] else "")
            for r in rows
        )

    @mcp.tool(description="List the reviewer's annotations, newest first, one compact line each: id, [kind/status], "
              "project, page path, target summary, message count, and the note (first 300 chars). "
              "`status` is a comma list (default open,acknowledged; use 'all' for every status). " + KIND_GUIDE,
              structured_output=False)
    async def list_annotations(
        project: str | None = None,
        status: str | None = "open,acknowledged",
        kind: str | None = None,
        page_url_contains: str | None = None,
        limit: int = 50,
    ) -> str:
        statuses = None
        if status and status.strip().lower() != "all":
            statuses = checked(parse_statuses, status)
        if kind:
            checked(choice, kind, "kind", KINDS)
        rows = hub.store.list_annotations(
            project=project or None, statuses=statuses, kind=kind or None,
            page_url_contains=page_url_contains or None, limit=max(1, min(limit, 500)),
        )
        if not rows:
            return "No matching annotations."
        return "\n".join(_line(a) for a in rows)

    @mcp.tool(description="Get one annotation in full: page, target (selector, tag, snippets, rect), the reviewer's "
              "note, the batch's overall note, and the whole thread oldest first; plus the screenshot of "
              "the annotated spot as an image when one exists. " + KIND_GUIDE, structured_output=False)
    async def get_annotation(id: str) -> list[ContentBlock]:
        ann = need(id)
        ann["batch_note"] = hub.store.batch_note(ann["batch_id"])
        ann["messages"] = hub.store.get_messages(id)
        content: list[ContentBlock] = [TextContent(type="text", text=json.dumps(ann, indent=2, ensure_ascii=False))]
        path = hub.store.shot_path(id)
        if ann["has_screenshot"] and path.is_file():
            content.append(ImageContent(type="image", data=base64.b64encode(path.read_bytes()).decode(), mime_type="image/png"))
        return content

    @mcp.tool(description="Reply in an annotation's thread as an agent message. `agent` is your short name "
              "(claude-code, codex, vision) and becomes the message author.", structured_output=False)
    async def reply(id: str, body: str, agent: str) -> str:
        need(id)
        body = checked(text, body, "body")
        agent = checked(agent_name, agent)
        msg = hub.store.add_message(id, body, agent, "agent")
        return json.dumps(msg)

    @mcp.tool(description="Set an annotation's status: open, acknowledged, resolved or wontfix. "
              "If `note` is given it is posted to the thread as an agent message from `agent`.",
              structured_output=False)
    async def set_status(id: str, status: str, agent: str, note: str | None = None) -> str:
        need(id)
        checked(choice, status, "status", STATUSES)
        agent = checked(agent_name, agent)
        note = checked(text, note, "note", required=False)
        ann = hub.store.update_annotation(id, {"status": status})
        if note:
            hub.store.add_message(id, note, agent, "agent")
            ann = hub.store.get_annotation(id)
        return _line(ann)

    @mcp.tool(description="Block until the reviewer sends new feedback: a new annotation, or a new human message on "
              "any thread (optionally only for one project). Returns them as JSON with a `cursor`; "
              "{\"timed_out\": true} (plus `cursor`) after timeout_seconds (default 120, max 600) when "
              "nothing arrived. ALWAYS pass the returned `cursor` back as `since` on your next call so "
              "nothing posted between calls is missed: with `since`, events after it are returned "
              "immediately if any exist, otherwise the call waits. Without `since` only feedback created "
              "after this call started is returned. " + KIND_GUIDE,
              structured_output=False)
    async def wait_for_feedback(
        ctx: Context, project: str | None = None, timeout_seconds: float = 120, since: int | None = None
    ) -> str:
        start = hub.feedback.seq if since is None else max(0, since)
        timeout = max(0.0, min(float(timeout_seconds), MAX_WAIT_SECONDS))
        deadline = time.monotonic() + timeout
        events = []
        while True:
            remaining = deadline - time.monotonic()
            events = await hub.feedback.wait(start, project or None, max(0.0, min(remaining, HEARTBEAT_SECONDS)))
            if events or remaining <= HEARTBEAT_SECONDS:
                break
            # Keep long waits alive for clients that asked for progress (no-op otherwise).
            await ctx.report_progress(timeout - (deadline - time.monotonic()), timeout, "waiting for feedback")
        cursor = hub.feedback.seq
        if not events:
            return json.dumps({"timed_out": True, "cursor": cursor})
        ann_ids = list(dict.fromkeys(e.annotation_id for e in events if e.type == "annotation"))
        msg_events = [e for e in events if e.type == "message"]
        annotations = hub.store.list_annotations(ids=ann_ids, limit=len(ann_ids)) if ann_ids else []
        messages = []
        for e in msg_events:
            thread = hub.store.get_messages(e.annotation_id)
            msg = next((m for m in thread if m["id"] == e.message_id), None)
            ann = hub.store.get_annotation(e.annotation_id)
            if msg and ann:
                messages.append({"annotation": _line(ann), **msg})
        return json.dumps({
            "timed_out": False,
            "cursor": cursor,
            "annotations": [{**a, "summary": _line(a)} for a in annotations],
            "messages": messages,
        }, ensure_ascii=False)

    return mcp
