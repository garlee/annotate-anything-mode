# Annotate Anything

A feedback tool: a reviewer annotates any web app in Chrome, and every agent harness reads and replies through one
hub. Contract: `SPEC.md`. Setup for a new user: `docs/SETUP-PROMPT.md`.

- `hub/`: Python (uv). REST + MCP (`/mcp`, streamable HTTP) + inbox page. Tests: `cd hub && uv run pytest -q`.
  Binds 127.0.0.1:4477. Run as a service with `hub/annotate-hub.service` (systemd user unit) or a launchd agent
  (see `hub/README.md`); restart it after changing hub code.
  Data `~/.local/share/annotate-hub/`, token `~/.config/annotate-hub/token`. Never print or commit the token, or
  write it into notes or handoffs.
- `extension/`: Chrome MV3, plain JS, no build. Settings (hub URL, token, name) are blank by default and entered on
  the options page. Tests: `cd extension-tests && npm ci && npm test` (headless Chromium against a mock hub).
- `docs/`: setup prompt. Root `README.md` is the overview; each part has its own README.
- Remote access is tailnet only (`tailscale serve`). Never use Tailscale Funnel or expose the hub publicly.
- Keep machine names, tailnet names, home paths and personal names out of code and docs; use placeholders such as
  `<hub-machine>` and `~/annotate-anything-mode`.
