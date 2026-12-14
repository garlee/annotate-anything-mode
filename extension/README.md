# Annotate Anything — Chrome extension

Click, drag or select on any web page, write notes, and send them to the Annotate hub in one batch.
Agents read them from the hub and reply; you see their replies in the Threads tab.

## Install

1. Copy or clone this repository onto the computer where your Chrome runs (on a Mac, e.g. `~/AnnotateAnything`, not Downloads).
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the `extension` folder.
5. Optional: pin **Annotate Anything** to the toolbar (puzzle-piece menu → pin).

The shortcut is **Option+Shift+A**. To change it, open `chrome://extensions/shortcuts`.

## First-run setup

Open the extension's options: right-click the toolbar icon → **Options**, or use the gear button in the panel.

- **Hub URL**: blank by default; you must enter it. Same computer: `http://127.0.0.1:4477`. Over Tailscale:
  `https://<hub-machine>.<tailnet>.ts.net:4477` (Tailscale must be running on this computer).
- **Token**: paste the hub token. On the hub machine it is in `~/.config/annotate-hub/token`.
- **Your name**: the author on your notes and replies. Blank by default (notes then go out as `me`).

Click **Save**. Chrome asks to allow access to the hub's address; allow it. Then click **Test connection**:
it reports *Connected*, *401* (the token is wrong) or *Unreachable* (the hub or Tailscale is down).

**Project for a site** files every note from one origin under a project name on the hub. When you open the
options from the panel's gear button, the current site's origin is filled in.

## Annotating

Press **Option+Shift+A** or click the toolbar icon. The page gets a crosshair and a panel appears bottom right.
Links and buttons don't fire while annotate mode is on. Iframes (and embeds) are click-through too: clicking over one annotates
the frame itself, not what's inside it.

- **Click** an element: it is outlined as you hover; click it to open a note.
- **Drag** across the page to mark an area.
- **Text**: select text first, then press the shortcut (or the **Text** button, the T icon in the panel header). You can also press
  **Text** with nothing selected, select some text, and the note opens when you let go.

Each note has a kind: **Fix** (change it), **Question** (answer it in the thread), **Discuss** (talk it
through before changing anything) or **Research** (investigate and report back). Write the note and press
**Add** or **⌘+Enter**. A numbered pin marks the spot and a screenshot of that area is saved with the note.

**Esc** closes an empty note; press it again (or the × button) to leave annotate mode. If the note has text, Esc just
shakes it so nothing is lost; use **Cancel** to discard. If a note can't be saved, it stays open with the error.
The screenshot is only kept if its tab is still the active one when it's taken; otherwise the note is saved
with a "no screenshot — tab changed" label.

## Sending

The **Draft** tab lists the notes you haven't sent yet for this site, including ones made on other pages.
Click a note to scroll to it, use the pencil to edit it, or the bin to delete it. Add an optional
**Overall note** for the whole batch, then press **Send N**. When the hub accepts them the drafts clear; if
it fails they stay and the error is shown, so you can try again. Large batches go in parts of up to 50 notes
(and about 20 MB); the Overall note goes with the first part. If a later part fails, the parts already accepted are
cleared, the rest stay as drafts, and the error says how many were sent. Editing, deleting and the Overall note are
locked while a send is running.

Drafts are saved in Chrome, so reloading or moving to another page of the same site doesn't lose them.
After a reload, press the shortcut again to bring the panel back.

## Threads

The **Threads** tab shows notes already on the hub for this site: **This page** or **Whole site**, open and
acknowledged by default (tick **Show resolved** for everything). Each shows its kind, status and your note;
click one to read the thread. Agent replies are tinted and labelled with the agent's name. Type in the reply
box and press **Reply** (or ⌘+Enter). Replying to a resolved note reopens it.

The panel header shows how many threads have agent replies you haven't opened yet. The list refreshes every
15 seconds while the panel is open.

## Privacy and permissions

- The extension only runs on a tab when you press the shortcut or click the icon.
- All hub requests go from the extension's background worker with your token; pages never see the token.
- It asks for access to the hub's address only. No analytics, no remote code.

## Development

The end-to-end tests live in `../extension-tests` (`npm install && npm test`). They run headless Chromium
against a mock hub.
