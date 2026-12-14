# Annotate Anything — spec v1

## Goal

A reviewer looks at web apps in Chrome. The agents that build them (Claude Code, Codex, Hermes or others) run on
the same machine or on another one, optionally joined by Tailscale. The reviewer wants to click or drag on any
page, write notes, send a whole batch at once, and hold a threaded discussion on a specific spot. Every agent
harness must be able to read the same feedback and reply.

Three parts:

1. **Hub** (`hub/`): one Python process on the hub machine. SQLite store, REST API for the extension, an MCP endpoint
   (streamable HTTP) for agents, and a small inbox web page.
2. **Extension** (`extension/`): Chrome MV3, plain JS, no build step. Loaded unpacked in the reviewer's Chrome.
3. **Agent hookup**: Claude Code, Codex and Hermes register the hub's MCP endpoint by URL.

Non-goals for v1: mobile, Firefox/Safari, writing into the shared task store, multi-user accounts.

## Network and security

- Hub binds `127.0.0.1:4477` only. Tailnet devices reach it through
  `tailscale serve` at `https://<hub-machine>.<tailnet>.ts.net:4477` (tailnet-only; never Funnel).
- The tailnet includes other people's devices, so **every route except `GET /health` requires
  `Authorization: Bearer <token>`**, including `/mcp` and the inbox's API calls. Compare in constant time.
- Token file default `~/.config/annotate-hub/token`. If missing, the hub generates 32 random bytes (urlsafe
  base64), writes it with mode 0600 (parent dir 0700), and prints its path (never the token) on start.
- `--token-file`, `--host`, `--port`, `--data-dir` flags; env fallbacks `ANNOTATE_HUB_TOKEN_FILE` etc.
- Data dir default `~/.local/share/annotate-hub/` (`hub.db`, `shots/<annotation_id>.png`).
- Request body limit 30 MB. Reject other content types with 415. No outbound network calls.

## Data model

annotation:
- `id`: `"an_" + 10 lowercase base32 chars`
- `batch_id`, `created_at`, `updated_at` (ISO 8601 UTC, ms precision)
- `project`: string or null. If null on create, filled from the origin→project map when one exists.
- `page_url`, `page_title`, `origin` (derived from `page_url` server-side)
- `kind`: one of `fix`, `question`, `discuss`, `research`
- `status`: one of `open`, `acknowledged`, `resolved`, `wontfix` (starts `open`)
- `body`: the reviewer's note text (required, 1..20000 chars)
- `author`: string, default `"me"`
- `target`: JSON object, stored as given (validated loosely: must be an object, ≤ 50 KB serialized):
  - `type`: `element` | `area` | `text` | `page`
  - `selector`: unique CSS selector (element/text), `tag`, `text_snippet` (≤ 300 chars),
    `html_snippet` (outerHTML ≤ 2000 chars), `selected_text` (text type), `component` (optional, framework
    component name if detectable)
  - `rect`: `{x, y, width, height}` in document coordinates; `viewport`: `{width, height, dpr, scrollX, scrollY}`
- `has_screenshot`: bool (PNG stored on disk, ≤ 8 MB decoded)

message (thread on an annotation):
- `id` (`"msg_" + 10 base32`), `annotation_id`, `author` (string), `role` (`human` | `agent`), `body`, `created_at`

batch: `id` (`"b_" + 10 base32`), `created_at`, `note` (optional overall comment), `author`.

project map: `origin` (e.g. `https://<hub-machine>.<tailnet>.ts.net:8443`) → `project` (e.g. `my-app`).

## REST API (JSON, all under bearer auth except /health)

- `GET /health` → `{"ok": true, "version": "1"}`
- `POST /api/batches`
  body `{"note"?: str, "author"?: str, "annotations": [{"kind", "body", "page_url", "page_title"?,
  "project"?, "target", "screenshot_png_base64"?}]}` (1..100 annotations; may span pages)
  → 201 `{"batch_id", "annotation_ids": [...]}`. All-or-nothing: any invalid item → 400 with
  `{"error", "index"}` and nothing stored.
- `GET /api/annotations?project=&origin=&page_url=&status=&kind=&batch_id=&limit=` → `{"annotations":[...]}`
  newest first. `status` accepts a comma list; default all. Each item includes `message_count`,
  `last_message_at`, `last_agent_message` (body truncated 280 or null). No screenshot bytes.
- `GET /api/annotations/{id}` → annotation + `"messages": [...]` oldest first. 404 if unknown.
- `GET /api/annotations/{id}/screenshot` → `image/png` or 404.
- `PATCH /api/annotations/{id}` body any of `{"status","kind","body"}` → updated annotation.
- `POST /api/annotations/{id}/messages` body `{"body", "author"?, "role"?}` (role default `human`)
  → 201 message. A `human` message on a `resolved`/`wontfix` annotation sets it back to `open`.
- `GET /api/projects` → `{"projects": [{"origin","project"}]}`;
  `PUT /api/projects` body `{"origin","project"}` upserts; `project: null` deletes.
- CORS: allow any origin, methods GET/POST/PATCH/PUT, header `Authorization, Content-Type`
  (bearer auth is the gate; the extension calls from its service worker).
- `GET /` → the inbox page (static HTML; it asks for the token once and keeps it in localStorage, then
  uses the REST API). Shows annotations grouped by project, filters by status/kind, the thread for one
  annotation with its screenshot, a reply box, and status buttons. Plain HTML/CSS/JS, no framework,
  works at 390 px and 1280 px wide.

## MCP endpoint (`/mcp`, streamable HTTP, same bearer token)

Server name `annotate-hub`. Tools (every agent-facing tool takes `agent`, a short name like `claude-code`,
`codex`, `vision`, used as the message author):

- `list_projects()` → projects with open counts.
- `list_annotations(project?, status? = "open,acknowledged", kind?, page_url_contains?, limit? = 50)`
  → compact lines: id, kind, status, project, page path, target summary (tag + text snippet), body
  (first 300 chars), message count.
- `get_annotation(id)` → full annotation as text (target JSON, thread) **plus the screenshot as MCP image
  content** when one exists.
- `reply(id, body, agent)` → adds an `agent` message.
- `set_status(id, status, agent, note?)` → updates status; `note` becomes an agent message.
- `wait_for_feedback(project?, timeout_seconds? = 120 (max 600))` → blocks until a new annotation is created
  or a new `human` message arrives after the call started (optionally for one project); returns them, or
  `{"timed_out": true}`. Implemented with an in-process asyncio condition, not polling SQLite in a tight loop.

Tool descriptions must tell the agent what `kind` means: `fix` = change it, `question` = answer in the thread,
`discuss` = talk it through before changing anything, `research` = investigate and report back in the thread
before changing anything.

## Extension behavior

- Toolbar button and shortcut `Alt+Shift+A` (Option+Shift+A on Mac) toggle **annotate mode** on the current
  tab (inject with `chrome.scripting` + `activeTab`; no always-on content script).
- All UI lives in a closed shadow root on a fixed host element (max z-index) so page CSS cannot break it and
  it does not break the page. Esc exits the mode.
- In annotate mode, page clicks are intercepted (capture phase, preventDefault + stopPropagation) so links
  and buttons do not fire.
  - Hover outlines the element under the cursor.
  - **Click** selects that element → popover anchored near it with kind chips (Fix · Question · Discuss ·
    Research, default Fix), a textarea, Add (Cmd/Ctrl+Enter) and Cancel.
  - **Drag** (> 6 px) draws a rectangle → area annotation, same popover.
  - **Text**: if the reviewer has a text selection when they press the shortcut or the toolbar's "Text" button,
    annotate that selection (`type: text`, `selected_text`, selector of the common ancestor element).
- Each added annotation gets a numbered pin at its spot (repositions on scroll/resize). A screenshot of the
  visible tab is captured at add time (`chrome.tabs.captureVisibleTab` in the service worker with the
  overlay hidden for that frame), cropped to the target rect plus 24 px padding, clamped to the viewport,
  scaled by dpr, max 1600 px on the long side.
- Floating panel (bottom-right, collapsible) with two tabs:
  - **Draft**: the unsent annotations (all pages of this origin; each shows its page path), click to scroll
    to it, edit text/kind, delete. An optional "Overall note". **Send N** posts one `POST /api/batches`.
    On success the drafts clear; on failure they stay and the error shows. Drafts persist in
    `chrome.storage.local` keyed by origin, so reloads and navigation do not lose them.
  - **Threads**: annotations already on the hub for this origin (filter: this page / whole site; status
    open+acknowledged by default, toggle all). Each shows kind, status, the reviewer's note, and the thread; agent
    replies are visually distinct. Reply box posts a `human` message. Polls every 15 s while the panel is
    open. The panel header shows a count of threads with agent replies the reviewer has not opened yet.
- **Options page**: hub URL (blank by default; e.g. `https://<hub-machine>.<tailnet>.ts.net:4477`), token, author name
  (blank by default; notes then go out as `me`), project for the current origin (writes `PUT /api/projects`), and "Test connection"
  (calls `/api/projects` with the token and reports OK / 401 / unreachable). Saving the hub URL requests
  the optional host permission for that origin only.
- All hub calls go through the service worker (`fetch` with the bearer header). Content scripts never see
  the token.
- Permissions: `activeTab`, `scripting`, `storage`; `optional_host_permissions: ["https://*/*",
  "http://*/*"]`. No `<all_urls>` content scripts. No remote code, no analytics.
- Selector generation: prefer `#id` (if unique and not auto-generated-looking), `[data-testid]`,
  `[data-test]`, `[aria-label]` on interactive elements, else a short `tag:nth-of-type` path from the nearest
  unique ancestor; verify `document.querySelectorAll(sel).length === 1`.
