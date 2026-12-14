# Annotate Anything

Click, drag or select on any web page, write a note (Fix · Question · Discuss · Research), send the whole batch at
once, and talk it through in a thread. Claude Code, Codex and Vision all read the same notes and reply.

- **Hub** (`hub/`): runs on the machine where your agents run; stores notes, threads and screenshots; serves MCP to every agent and an inbox
  page. See `hub/README.md`.
- **Chrome extension** (`extension/`): the part you use in your browser. See `extension/README.md`.

## For agents

Use the `annotate-hub` MCP tools. Start with `list_annotations(project=...)`, open one with `get_annotation` (includes
the screenshot), answer in the thread with `reply`, and close with `set_status`. Kinds: **fix** = change it;
**question** = answer in the thread; **discuss** and **research** = report back in the thread before changing
anything. To wait for the reviewer live, loop on `wait_for_feedback` and pass back the returned `cursor`.
