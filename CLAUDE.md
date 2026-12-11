# Annotate Anything

Gar's feedback tool: he annotates any web app in Chrome on his MacBook, and every agent harness reads and replies
through one hub on omarchy. Contract: `SPEC.md`.

- `hub/`: Python (uv). REST + MCP (`/mcp`, streamable HTTP) + inbox page. Tests: `cd hub && uv run pytest -q`.
  Live: systemd user unit `annotate-hub` on 127.0.0.1:4477 (`systemctl --user restart annotate-hub` after changes).
  Data `~/.local/share/annotate-hub/`, token `~/.config/annotate-hub/token` (never print or commit it).
  Tailnet URL `https://omarchy.tail8dc11e.ts.net:4477` (tailnet only; never Funnel).
- `extension/`: Chrome MV3, plain JS, no build. Tests: `cd extension-tests && npm ci && npm test`.
- Registered as MCP server `annotate-hub` in Claude Code (user scope), Codex (`~/.codex/config.toml`) and Hermes
  (`~/.hermes/config.yaml`, token in `~/.hermes/.env` as `ANNOTATE_HUB_TOKEN`).
- Shared task: `annotate-anything-mode` in the claude-vision-workspace task store.
