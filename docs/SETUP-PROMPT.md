# Set up Annotate Anything — paste this into your coding agent

Set up "Annotate Anything" for me. It has two parts:

- A **Chrome extension** that lets me click, drag or select text on any web page, write a note (Fix, Question,
  Discuss or Research), send all my notes in one batch, and discuss each one in a thread.
- A small **hub** that stores those notes with screenshots and serves them to my coding agents over MCP, so every
  agent I use (Claude Code, Codex, Hermes or others) reads the same feedback and replies in the same threads.

The code is at https://github.com/garlee/annotate-anything-mode. Read `README.md`, `SPEC.md`, `hub/README.md`
and `extension/README.md` before you start. Use the code as it is; don't rewrite it.

## 1. Ask me first (only these)

- Does my browser run on the same computer as my agents, or a different one (e.g. a laptop plus a build server)?
- If different: are both computers on Tailscale?
- Which agent tools should be connected?

## 2. Run the hub where my agents run

- Clone the repo there. `cd hub && uv run pytest -q` must pass before you go on.
- Run it as a background service on 127.0.0.1:4477: a systemd user unit on Linux (adapt the paths in
  `hub/annotate-hub.service` to this machine) or a launchd agent on macOS. It must restart on failure and on login.
- Check: `curl 127.0.0.1:4477/health` returns ok, and `curl -o /dev/null -w '%{http_code}' 127.0.0.1:4477/api/projects`
  returns 401.
- The hub creates its token at `~/.config/annotate-hub/token` (mode 600). Never paste the token into chat,
  commit it, or write it into notes or handoffs.

## 3. Let my browser reach the hub

- Same computer: the hub URL is `http://127.0.0.1:4477`.
- Different computers on Tailscale: the hub must be reachable **only inside my tailnet**. Ask me to run
  `sudo tailscale serve --bg --https=4477 http://127.0.0.1:4477` (it needs admin rights). The hub URL is then
  `https://<hub machine>.<tailnet>.ts.net:4477`. Never use `tailscale funnel` and never expose it to the public
  internet. Check `/health` through that URL.

## 4. Connect every agent tool I named

Back up each config file before editing it, use the commands in `hub/README.md`, and show me each check's output.

- **Claude Code:** `claude mcp add --scope user --transport http annotate-hub http://127.0.0.1:4477/mcp --header "Authorization: Bearer <token>"`.
  Check: `claude mcp list` shows annotate-hub Connected.
- **Codex:** add `[mcp_servers.annotate-hub]` to `~/.codex/config.toml` with `url`, `tool_timeout_sec = 660` and an
  `http_headers` Authorization entry. Check the TOML parses and `codex mcp list` shows it enabled.
- **Hermes:** add an `annotate-hub` entry under `mcp_servers:` with `url`, `headers: {Authorization: "Bearer ${ANNOTATE_HUB_TOKEN}"}`
  and `timeout: 660`; put `ANNOTATE_HUB_TOKEN=<token>` in `~/.hermes/.env`. Check: `hermes mcp test annotate-hub`
  lists 6 tools.
- Agents on other machines use the tailnet URL with `/mcp` on the end.

## 5. Install the extension in my Chrome

- Put the `extension/` folder on the computer where my browser runs (on a Mac, use `~/AnnotateAnything`, not
  Downloads).
- Then walk me through it: `chrome://extensions` → turn on Developer mode → Load unpacked → choose that folder →
  Details → Extension options → enter the hub URL, the token and my name (all three are blank by default, so type them in) → Save → Test connection (must say OK).
- For each app I'll review, map its address to a project name yourself:
  `PUT /api/projects {"origin": "<app origin>", "project": "<project folder name>"}`.

## 6. Prove it works end to end

- Ask me to open one of my apps, press Option+Shift+A (Alt+Shift+A on Windows/Linux), leave a note and press Send.
- Then: `list_annotations`, `get_annotation` (tell me what you see in the screenshot), `reply` in its thread, and
  `set_status` to acknowledged. Ask me to confirm your reply shows in the extension's Threads tab.

## 7. Make it a habit for my agents

Show me this text, then add it to my agents' standing instructions (CLAUDE.md, AGENTS.md or Hermes memory):

> Before working on any app, check the `annotate-hub` MCP tools for notes on that project
> (`list_annotations(project=...)`). fix = make the change. question = answer in the thread. discuss and
> research = report back in the thread before changing anything. Reply in the thread and set the status as you go.

## Finish with

The hub URL, which agents are connected (with each check's output), and anything I still need to do myself.
