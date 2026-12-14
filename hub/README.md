# annotate-hub

The hub for Annotate Anything: one Python process with a SQLite store, the REST API the Chrome
extension talks to, an MCP endpoint (streamable HTTP) for agents, and a small inbox page.
The contract is `../SPEC.md`.

## Run

```sh
cd hub
uv run annotate-hub                 # 127.0.0.1:4477
uv run pytest -q                    # tests
```

Flags (each has an env fallback):

| flag | env | default |
| --- | --- | --- |
| `--host` | `ANNOTATE_HUB_HOST` | `127.0.0.1` |
| `--port` | `ANNOTATE_HUB_PORT` | `4477` |
| `--data-dir` | `ANNOTATE_HUB_DATA_DIR` | `~/.local/share/annotate-hub` (`hub.db`, `shots/<id>.png`) |
| `--token-file` | `ANNOTATE_HUB_TOKEN_FILE` | `~/.config/annotate-hub/token` |

On first start the hub creates the token file (32 random bytes, urlsafe base64, mode 0600, parent
dir 0700) and prints its path, never the token. Bind 127.0.0.1 only; tailnet devices reach the hub
through `tailscale serve` at `https://<hub-machine>.<tailnet>.ts.net:4477` (tailnet-only, never Funnel).

Run as a service: `annotate-hub.service` is a systemd **user** unit
(`cp annotate-hub.service ~/.config/systemd/user/ && systemctl --user daemon-reload &&
systemctl --user enable --now annotate-hub`). It expects this repo at
`~/annotate-anything-mode` (the unit uses `%h`, your home directory) and finds `uv` through a login shell;
edit the project path in `ExecStart` if you cloned it elsewhere.

### macOS (launchd)

Save this as `~/Library/LaunchAgents/com.annotate-hub.plist`, replacing `YOU` with your short user name and the
project path if needed (launchd does not expand `~`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.annotate-hub</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-lc</string>
    <string>exec uv run --project /Users/YOU/annotate-anything-mode/hub annotate-hub</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/annotate-hub.log</string>
  <key>StandardErrorPath</key><string>/tmp/annotate-hub.log</string>
</dict>
</plist>
```

Load it with `launchctl load ~/Library/LaunchAgents/com.annotate-hub.plist` (unload with `launchctl unload`).
Check with `curl 127.0.0.1:4477/health`.

## Auth

Every route needs `Authorization: Bearer <token>` except `GET /health` and `GET /` (the inbox shell:
static HTML with no data; it asks for the token once, keeps it in localStorage and sends it on every
API call). CORS preflight `OPTIONS` is answered without a token.

## Endpoints

- REST: `/api/batches`, `/api/annotations[...]`, `/api/projects` (see `SPEC.md`).
- Inbox: `http://127.0.0.1:4477/` (or the tailnet URL).
- MCP: `http://127.0.0.1:4477/mcp` (stateless streamable HTTP, server name `annotate-hub`).
  Tools: `list_projects`, `list_annotations`, `get_annotation`, `reply`, `set_status`, `wait_for_feedback`.

`wait_for_feedback` can block for up to 600 s. Give your client a tool timeout above that (below),
otherwise it gives up first. While waiting the hub sends a progress notification every 15 s to
clients that asked for progress.

Every `wait_for_feedback` result carries a `cursor` (the event sequence number), including
`{"timed_out": true, "cursor": N}`. Pass it back as `since` on the next call: events after it are
returned immediately if any exist, otherwise the call waits, so nothing posted between calls is
missed. Without `since`, only feedback created after the call starts is returned.

## Register with agents

On the hub machine use the local URL. From another tailnet machine use
`https://<hub-machine>.<tailnet>.ts.net:4477/mcp` instead.

Claude Code:

```sh
claude mcp add --transport http annotate-hub http://127.0.0.1:4477/mcp \
  --header "Authorization: Bearer $(cat ~/.config/annotate-hub/token)"
```

(This writes the token into Claude Code's config. Set `MCP_TOOL_TIMEOUT=660000` in the environment
if long `wait_for_feedback` calls get cut off.)

Codex (`~/.codex/config.toml`; the token is read from an env var at runtime):

```sh
codex mcp add annotate-hub --url http://127.0.0.1:4477/mcp --bearer-token-env-var ANNOTATE_HUB_TOKEN
```

or by hand:

```toml
[mcp_servers.annotate-hub]
url = "http://127.0.0.1:4477/mcp"
bearer_token_env_var = "ANNOTATE_HUB_TOKEN"
tool_timeout_sec = 660
```

and export the token where Codex runs: `export ANNOTATE_HUB_TOKEN="$(cat ~/.config/annotate-hub/token)"`.

Hermes (`mcp_servers:` in the Hermes config; `${VAR}` is resolved from Hermes's secret scope, e.g.
`~/.hermes/.env`):

```yaml
mcp_servers:
  annotate-hub:
    url: http://127.0.0.1:4477/mcp
    headers:
      Authorization: "Bearer ${ANNOTATE_HUB_TOKEN}"
    timeout: 660
```

with `ANNOTATE_HUB_TOKEN=<contents of ~/.config/annotate-hub/token>` in Hermes's env file.
