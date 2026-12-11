// Annotate Anything — overlay. Injected on demand by the service worker.
// Injecting it again toggles the mode (or annotates the current text selection).
// All UI lives in a closed shadow root. Hub access goes through the service worker;
// this script never handles credentials.

(() => {
  const INSTANCE = '__annotateAnythingOverlay_v1';
  if (window[INSTANCE]) {
    window[INSTANCE].toggle();
    return;
  }

  const KINDS = [
    { id: 'fix', label: 'Fix', placeholder: 'What should change?' },
    { id: 'question', label: 'Question', placeholder: 'What do you want to know?' },
    { id: 'discuss', label: 'Discuss', placeholder: 'What should we talk through first?' },
    { id: 'research', label: 'Research', placeholder: 'What should be looked into?' },
  ];
  const KIND_LABEL = Object.fromEntries(KINDS.map((k) => [k.id, k.label]));
  const STATUS_LABEL = { open: 'Open', acknowledged: 'Acknowledged', resolved: 'Resolved', wontfix: "Won't fix" };
  const DRAG_THRESHOLD = 6;
  const POLL_MS = 15000;
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

  // ---------------------------------------------------------------------------
  // State

  let active = false;
  let host = null;
  let shadow = null;
  let els = {};
  let drafts = { note: '', items: [] };
  let threads = [];
  let threadDetail = null;
  let popover = null;
  let hoverEl = null;
  let drag = null;
  let pollTimer = null;
  let hrefTimer = null;
  let lastHref = location.href;
  let rafPending = false;
  const ui = {
    collapsed: false,
    tab: 'draft',
    scope: 'page',
    allStatuses: false,
    textMode: false,
    sending: false,
    draftError: null,
    threadsError: null,
    openThreadId: null,
    loadingThreads: false,
  };

  // ---------------------------------------------------------------------------
  // Small helpers

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : String(c));
    }
    return el;
  }

  const ICONS = {
    close: 'M6 6l12 12M18 6L6 18',
    chevronDown: 'M6 9l6 6 6-6',
    chevronUp: 'M6 15l6-6 6 6',
    back: 'M15 6l-6 6 6 6',
    text: 'M5 6h14M12 6v13M9 19h6',
    gear: 'M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z',
    trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4h6v3',
    edit: 'M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4',
  };
  function icon(name) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'aa-icon');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', ICONS[name]);
    svg.append(p);
    return svg;
  }

  function send(type, data) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type, ...(data || {}) }, (res) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(res || { ok: false, error: 'No response from the extension.' });
        });
      } catch {
        resolve({ ok: false, error: 'The extension was reloaded. Refresh this page to keep annotating.' });
      }
    });
  }

  function ago(iso) {
    const s = (Date.now() - Date.parse(iso)) / 1000;
    if (!Number.isFinite(s)) return '';
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
  }
  function pathOf(url) {
    try { const u = new URL(url); return (u.pathname + u.search + u.hash) || '/'; } catch { return url; }
  }
  function squash(s, max) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  }
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

  // ---------------------------------------------------------------------------
  // Selectors and targets

  function cssStr(v) {
    return `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ')}"`;
  }
  function isUnique(sel) {
    try { return document.querySelectorAll(sel).length === 1; } catch { return false; }
  }
  function looksGenerated(id) {
    return id.length > 64 || /\d{4,}/.test(id) || /[0-9a-f]{8,}/i.test(id) ||
      /^:|:$|^(radix-|headlessui-|react-aria|mui-|ember\d|ext-gen|yui_|cdk-|downshift-|rc-|tippy-|__)/i.test(id);
  }
  function isInteractive(el) {
    return el.matches('a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[tabindex]');
  }
  function anchorFor(el) {
    if (el.id && !looksGenerated(el.id)) {
      const s = `#${CSS.escape(el.id)}`;
      if (isUnique(s)) return s;
    }
    const tag = CSS.escape(el.localName);
    for (const attr of ['data-testid', 'data-test']) {
      const v = el.getAttribute(attr);
      if (v) {
        const s = `${tag}[${attr}=${cssStr(v)}]`;
        if (isUnique(s)) return s;
      }
    }
    if (isInteractive(el)) {
      const v = el.getAttribute('aria-label');
      if (v && v.length <= 120) {
        const s = `${tag}[aria-label=${cssStr(v)}]`;
        if (isUnique(s)) return s;
      }
    }
    return null;
  }
  function segment(el) {
    const tag = CSS.escape(el.localName);
    const parent = el.parentElement;
    if (!parent) return tag;
    const same = Array.from(parent.children).filter((c) => c.localName === el.localName);
    return same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(el) + 1})` : tag;
  }
  function selectorFor(el) {
    if (el === document.documentElement) return 'html';
    if (el === document.body) return 'body';
    const own = anchorFor(el);
    if (own) return own;
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur === document.documentElement) { parts.unshift('html'); break; }
      if (cur !== el) {
        const anchor = anchorFor(cur);
        if (anchor) { parts.unshift(anchor); break; }
      }
      parts.unshift(segment(cur));
      const s = parts.join(' > ');
      if (isUnique(s)) return s;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  // Pinch zoom: the captured image covers the visual viewport, not the layout viewport.
  function visualInfo() {
    const v = window.visualViewport;
    if (!v) return { scale: 1, offsetLeft: 0, offsetTop: 0 };
    return { scale: v.scale, offsetLeft: v.offsetLeft, offsetTop: v.offsetTop };
  }
  function viewportInfo() {
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
    };
  }
  function docRect(r) {
    return {
      x: Math.round(r.left + window.scrollX),
      y: Math.round(r.top + window.scrollY),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  }
  function elementInfo(el) {
    return {
      selector: selectorFor(el),
      tag: el.localName,
      text_snippet: squash(el.innerText || el.textContent, 300),
      html_snippet: (el.outerHTML || '').slice(0, 2000),
    };
  }

  // A "selection" describes what the popover is about. viewRect() returns its
  // current viewport rectangle (follows scroll and layout).
  function elementSelection(el) {
    return {
      type: 'element',
      label: `<${el.localName}> ${squash(el.innerText || el.textContent, 60)}`,
      viewRect: () => el.getBoundingClientRect(),
      target: () => ({ type: 'element', ...elementInfo(el), rect: docRect(el.getBoundingClientRect()), viewport: viewportInfo() }),
    };
  }
  function areaSelection(rect) {
    return {
      type: 'area',
      label: `Area ${rect.width} × ${rect.height}`,
      viewRect: () => new DOMRect(rect.x - window.scrollX, rect.y - window.scrollY, rect.width, rect.height),
      target: () => ({ type: 'area', rect: { ...rect }, viewport: viewportInfo() }),
    };
  }
  function currentTextSelection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const text = sel.toString().trim();
    if (!text) return null;
    const range = sel.getRangeAt(0).cloneRange();
    let anc = range.commonAncestorContainer;
    if (anc.nodeType !== 1) anc = anc.parentElement;
    if (!anc || (host && (anc === host || host.contains(anc)))) return null;
    return { range, el: anc, text };
  }
  function textSelection({ range, el, text }) {
    return {
      type: 'text',
      label: `“${squash(text, 60)}”`,
      viewRect: () => range.getBoundingClientRect(),
      target: () => ({
        type: 'text',
        selected_text: text.slice(0, 5000),
        ...elementInfo(el),
        rect: docRect(range.getBoundingClientRect()),
        viewport: viewportInfo(),
      }),
    };
  }

  // ---------------------------------------------------------------------------
  // Styles

  const CSS_TEXT = `
:host {
  --bg: #ffffff; --bg-subtle: #f6f6f8; --bg-hover: #efeff3; --fg: #1b1b20; --muted: #6a6a75;
  --border: #e3e3e9; --accent: #4f46e5; --accent-hover: #4338ca; --accent-soft: rgba(79,70,229,.10);
  --danger: #b4232c; --danger-soft: #fdecec; --ok: #0d7a5f;
  --shadow: 0 16px 40px rgba(16,16,28,.18), 0 2px 8px rgba(16,16,28,.08);
  --focus: 0 0 0 3px rgba(79,70,229,.35);
  --fix-fg: #b4232c; --fix-bg: #fdecec; --fix-dot: #e5484d;
  --question-fg: #1f5bd8; --question-bg: #e8f0fe; --question-dot: #3b82f6;
  --discuss-fg: #6b3fd4; --discuss-bg: #f1ebfe; --discuss-dot: #8b5cf6;
  --research-fg: #0d7a5f; --research-bg: #e3f5ee; --research-dot: #12a594;
  --agent-bg: #f1f0fd; --agent-border: #c7c3f5;
}
@media (prefers-color-scheme: dark) {
  :host {
    --bg: #1c1c21; --bg-subtle: #25252c; --bg-hover: #2d2d35; --fg: #ececf1; --muted: #a0a0ac;
    --border: #36363f; --accent: #8b85ff; --accent-hover: #a29dff; --accent-soft: rgba(139,133,255,.16);
    --danger: #ff8a8f; --danger-soft: rgba(229,72,77,.16); --ok: #4cc9a0;
    --shadow: 0 16px 40px rgba(0,0,0,.5), 0 2px 8px rgba(0,0,0,.3);
    --focus: 0 0 0 3px rgba(139,133,255,.45);
    --fix-fg: #ff9a9e; --fix-bg: rgba(229,72,77,.16);
    --question-fg: #8ab4ff; --question-bg: rgba(59,130,246,.18);
    --discuss-fg: #c4a8ff; --discuss-bg: rgba(139,92,246,.2);
    --research-fg: #5fd4b0; --research-bg: rgba(18,165,148,.18);
    --agent-bg: rgba(139,133,255,.12); --agent-border: rgba(139,133,255,.4);
  }
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
.ui {
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  font-size: 13px; line-height: 1.45; color: var(--fg); letter-spacing: normal; text-align: left;
  -webkit-font-smoothing: antialiased; cursor: default; pointer-events: auto;
}
button, textarea, input { font: inherit; color: inherit; margin: 0; }
button { cursor: pointer; border: 0; background: none; padding: 0; }
button:disabled { cursor: default; opacity: .5; }
:focus { outline: none; }
:focus-visible { outline: none; box-shadow: var(--focus); }
.aa-icon { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; flex: none; }

/* Page decorations */
.aa-hover, .aa-selected, .aa-dragrect {
  position: fixed; pointer-events: none; border-radius: 3px; display: none;
}
.aa-hover { outline: 2px solid var(--accent); outline-offset: 1px; background: var(--accent-soft); transition: all 60ms ease-out; }
.aa-selected { outline: 2px solid var(--accent); outline-offset: 2px; background: rgba(79,70,229,.08); }
.aa-dragrect { border: 1.5px dashed var(--accent); background: rgba(79,70,229,.10); }
.aa-hover-label {
  position: fixed; pointer-events: none; display: none; padding: 2px 6px; border-radius: 4px;
  background: var(--accent); color: #fff; font: 600 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
  white-space: nowrap; max-width: 320px; overflow: hidden; text-overflow: ellipsis;
}

/* Pins */
.aa-pin {
  position: fixed; width: 22px; height: 22px; margin: -11px 0 0 -11px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center; color: #fff; font-size: 11px; font-weight: 700;
  background: var(--pin, var(--accent)); box-shadow: 0 0 0 2px #fff, 0 2px 6px rgba(0,0,0,.3);
  transition: transform 120ms ease-out;
}
.aa-pin:hover { transform: scale(1.12); }
.aa-pin[data-kind=fix] { --pin: var(--fix-dot); }
.aa-pin[data-kind=question] { --pin: var(--question-dot); }
.aa-pin[data-kind=discuss] { --pin: var(--discuss-dot); }
.aa-pin[data-kind=research] { --pin: var(--research-dot); }

/* Kind and status chips */
.aa-chip {
  display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 10px; border-radius: 999px;
  font-size: 12px; font-weight: 600; border: 1px solid var(--border); background: var(--bg); color: var(--muted);
  transition: background 100ms, color 100ms, border-color 100ms;
}
.aa-chip::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--dot); }
.aa-chip:hover { background: var(--bg-hover); }
.aa-chip[aria-pressed=true], .aa-tag { background: var(--kbg); color: var(--kfg); border-color: transparent; }
.aa-chip[data-kind=fix], .aa-tag[data-kind=fix] { --kbg: var(--fix-bg); --kfg: var(--fix-fg); --dot: var(--fix-dot); }
.aa-chip[data-kind=question], .aa-tag[data-kind=question] { --kbg: var(--question-bg); --kfg: var(--question-fg); --dot: var(--question-dot); }
.aa-chip[data-kind=discuss], .aa-tag[data-kind=discuss] { --kbg: var(--discuss-bg); --kfg: var(--discuss-fg); --dot: var(--discuss-dot); }
.aa-chip[data-kind=research], .aa-tag[data-kind=research] { --kbg: var(--research-bg); --kfg: var(--research-fg); --dot: var(--research-dot); }
.aa-tag {
  display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 8px; border-radius: 999px;
  font-size: 11px; font-weight: 600; white-space: nowrap;
}
.aa-tag::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--dot); }
.aa-status { display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border-radius: 4px;
  font-size: 11px; font-weight: 600; color: var(--muted); background: var(--bg-subtle); white-space: nowrap; }
.aa-status[data-status=acknowledged] { color: #9a5b00; background: #fff4dc; }
.aa-status[data-status=resolved] { color: var(--ok); background: rgba(18,165,148,.12); }
@media (prefers-color-scheme: dark) { .aa-status[data-status=acknowledged] { color: #ffc46b; background: rgba(255,170,0,.14); } }

/* Buttons and fields */
.aa-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 12px;
  border-radius: 7px; font-weight: 600; font-size: 13px; border: 1px solid var(--border); background: var(--bg);
  transition: background 100ms, border-color 100ms;
}
.aa-btn:hover:not(:disabled) { background: var(--bg-hover); }
.aa-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.aa-btn.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
.aa-iconbtn {
  width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center;
  border-radius: 6px; color: var(--muted); transition: background 100ms, color 100ms;
}
.aa-iconbtn:hover { background: var(--bg-hover); color: var(--fg); }
.aa-iconbtn[aria-pressed=true] { background: var(--accent-soft); color: var(--accent); }
textarea.aa-field {
  display: block; width: 100%; resize: vertical; min-height: 72px; max-height: 240px; padding: 8px 10px;
  border: 1px solid var(--border); border-radius: 8px; background: var(--bg); line-height: 1.45;
  transition: border-color 100ms, box-shadow 100ms;
}
textarea.aa-field:focus { border-color: var(--accent); box-shadow: var(--focus); }
textarea.aa-field::placeholder { color: var(--muted); opacity: .8; }
.aa-label { display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin: 0 0 6px; }
.aa-error { color: var(--danger); background: var(--danger-soft); border-radius: 6px; padding: 6px 9px; font-size: 12px; }
.aa-error button { text-decoration: underline; font-weight: 600; }
.aa-noshot { font-size: 11px; color: var(--muted); margin-top: 2px; }
.aa-muted { color: var(--muted); }
.aa-kbd { font-size: 11px; color: var(--muted); }

/* Popover */
.aa-popover {
  position: fixed; width: 368px; max-width: calc(100vw - 16px); background: var(--bg); border: 1px solid var(--border);
  border-radius: 12px; box-shadow: var(--shadow); padding: 12px; display: flex; flex-direction: column; gap: 10px;
  animation: aa-in 140ms ease-out;
}
.aa-popover.shake { animation: aa-shake 260ms ease-in-out; }
.aa-pop-title { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.aa-pop-title strong { font-size: 13px; flex: none; }
.aa-pop-target { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.aa-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.aa-pop-foot { display: flex; align-items: center; gap: 8px; }
.aa-pop-foot .aa-kbd { margin-right: auto; }

/* Panel */
.aa-panel {
  position: fixed; right: 16px; bottom: 16px; width: 360px; max-width: calc(100vw - 32px);
  max-height: min(600px, calc(100vh - 32px)); display: flex; flex-direction: column;
  background: var(--bg); border: 1px solid var(--border); border-radius: 14px; box-shadow: var(--shadow);
  overflow: hidden; animation: aa-in 160ms ease-out;
}
.aa-head { display: flex; align-items: center; gap: 6px; padding: 8px 8px 8px 12px; }
.aa-title { display: flex; align-items: center; gap: 8px; font-weight: 650; font-size: 13px; margin-right: auto; min-width: 0; }
.aa-live { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); flex: none; }
.aa-unread-badge { font-size: 11px; font-weight: 700; color: #fff; background: var(--accent); border-radius: 999px; padding: 1px 7px; }
.aa-sub { font-size: 12px; font-weight: 500; color: var(--muted); }
.aa-tabs { display: flex; gap: 2px; padding: 0 8px; border-bottom: 1px solid var(--border); }
.aa-tab {
  position: relative; padding: 8px 10px 9px; font-weight: 600; color: var(--muted); border-radius: 6px 6px 0 0;
  display: inline-flex; align-items: center; gap: 6px;
}
.aa-tab:hover { color: var(--fg); }
.aa-tab[aria-selected=true] { color: var(--fg); }
.aa-tab[aria-selected=true]::after { content: ""; position: absolute; left: 8px; right: 8px; bottom: -1px; height: 2px; border-radius: 2px; background: var(--accent); }
.aa-count { font-size: 11px; font-weight: 700; color: var(--muted); background: var(--bg-subtle); border-radius: 999px; padding: 0 6px; min-width: 18px; text-align: center; }
.aa-count.hot { color: #fff; background: var(--accent); }
.aa-content { display: flex; flex-direction: column; min-height: 0; flex: 1; }
.aa-view { display: flex; flex-direction: column; min-height: 0; flex: 1; }
.aa-body { overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; min-height: 80px; }
.aa-empty { color: var(--muted); font-size: 12.5px; padding: 6px 2px; }
.aa-foot { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-top: 1px solid var(--border); background: var(--bg-subtle); }
.aa-foot .aa-grow { flex: 1; min-width: 0; }

.aa-list { display: flex; flex-direction: column; gap: 6px; }
.aa-item {
  display: flex; gap: 10px; align-items: flex-start; padding: 8px; border-radius: 9px; border: 1px solid var(--border);
  background: var(--bg); transition: background 100ms, border-color 100ms; text-align: left; width: 100%;
}
.aa-item:hover { background: var(--bg-subtle); }
.aa-item.flash { border-color: var(--accent); box-shadow: var(--focus); }
.aa-num {
  width: 20px; height: 20px; border-radius: 50%; flex: none; display: flex; align-items: center; justify-content: center;
  font-size: 11px; font-weight: 700; color: #fff; background: var(--pin, var(--accent)); margin-top: 1px;
}
.aa-num[data-kind=fix] { --pin: var(--fix-dot); }
.aa-num[data-kind=question] { --pin: var(--question-dot); }
.aa-num[data-kind=discuss] { --pin: var(--discuss-dot); }
.aa-num[data-kind=research] { --pin: var(--research-dot); }
.aa-item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.aa-item-meta { display: flex; align-items: center; gap: 6px; min-width: 0; }
.aa-path { font-size: 11.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.aa-item-text { overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; word-break: break-word; white-space: pre-wrap; }
.aa-item-actions { display: flex; gap: 2px; flex: none; }
.aa-item-actions .aa-iconbtn { width: 24px; height: 24px; }
.aa-item-actions .aa-icon { width: 14px; height: 14px; }
.aa-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); flex: none; }

.aa-controls { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
.aa-seg { display: inline-flex; padding: 2px; background: var(--bg-subtle); border-radius: 8px; border: 1px solid var(--border); }
.aa-seg button { padding: 3px 10px; border-radius: 6px; font-size: 12px; font-weight: 600; color: var(--muted); }
.aa-seg button[aria-pressed=true] { background: var(--bg); color: var(--fg); box-shadow: 0 1px 2px rgba(0,0,0,.08); }
.aa-toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); cursor: pointer; }
.aa-toggle input { accent-color: var(--accent); margin: 0; cursor: pointer; }
.aa-agent-preview { font-size: 12px; color: var(--muted); border-left: 2px solid var(--agent-border); padding-left: 8px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.aa-agent-preview b { color: var(--accent); font-weight: 600; }

.aa-detail-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.aa-note {
  border-radius: 9px; background: var(--bg-subtle); padding: 8px 10px; white-space: pre-wrap; word-break: break-word;
}
.aa-msgs { display: flex; flex-direction: column; gap: 8px; }
.aa-msg { max-width: 88%; border-radius: 10px; padding: 7px 10px; white-space: pre-wrap; word-break: break-word; }
.aa-msg-meta { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--muted); margin-bottom: 2px; }
.aa-msg-author { font-weight: 700; color: var(--fg); }
.aa-msg.human { align-self: flex-end; background: var(--bg-subtle); border: 1px solid var(--border); }
.aa-msg.agent { align-self: flex-start; background: var(--agent-bg); border: 1px solid var(--agent-border); border-left: 3px solid var(--accent); }
.aa-msg.agent .aa-msg-author { color: var(--accent); }
.aa-role { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--accent); background: var(--accent-soft); border-radius: 4px; padding: 0 5px; }
.aa-reply { display: flex; flex-direction: column; gap: 8px; }
.aa-reply textarea { min-height: 56px; }
.aa-reply-row { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.aa-reply-row .aa-kbd { margin-right: auto; }
.aa-toast {
  position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); background: var(--fg); color: var(--bg);
  border-radius: 8px; padding: 8px 12px; font-size: 12.5px; box-shadow: var(--shadow); animation: aa-in 140ms ease-out;
}
.aa-hint { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); padding: 6px 12px; border-radius: 999px;
  background: var(--fg); color: var(--bg); font-size: 12px; font-weight: 500; box-shadow: var(--shadow); pointer-events: none; }

@keyframes aa-in { from { opacity: 0; transform: translateY(4px) scale(.985); } }
@keyframes aa-shake { 25% { transform: translateX(-4px); } 75% { transform: translateX(4px); } }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
`;

  let cursorSheet = null;
  function setPageCursor(kind) {
    try {
      if (!cursorSheet) cursorSheet = new CSSStyleSheet();
      // Frames get pointer-events: none so a click lands on the page behind them (their
      // inner documents never see it); elementFrom() maps that click to the frame element.
      cursorSheet.replaceSync(kind
        ? `html, html * { cursor: ${kind} !important; } iframe, frame, embed, object { pointer-events: none !important; }`
        : '');
      if (!document.adoptedStyleSheets.includes(cursorSheet)) {
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, cursorSheet];
      }
    } catch { /* cosmetic only */ }
  }
  function removePageCursor() {
    try {
      if (cursorSheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== cursorSheet);
    } catch { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // Host and static UI

  const HOST_STYLE = [
    'all: initial', 'position: fixed', 'top: 0', 'left: 0', 'right: auto', 'bottom: auto',
    'width: 0', 'height: 0', 'margin: 0', 'padding: 0', 'border: 0', 'overflow: visible',
    'background: transparent', 'z-index: 2147483647', 'display: block', 'pointer-events: none',
    'transform: none', 'filter: none', 'contain: none', 'visibility: visible', 'opacity: 1',
  ].map((d) => `${d} !important`).join('; ');

  function buildHost() {
    host = document.createElement('annotate-anything-overlay');
    host.style.cssText = HOST_STYLE;
    shadow = host.attachShadow({ mode: 'closed' });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS_TEXT);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      shadow.append(h('style', { text: CSS_TEXT }));
    }
    // Keep events from our UI away from page listeners further up the tree.
    for (const type of ['keydown', 'keyup', 'keypress', 'click', 'dblclick', 'mousedown', 'mouseup',
      'pointerdown', 'pointerup', 'input', 'beforeinput', 'wheel', 'contextmenu', 'focusin', 'focusout', 'copy', 'paste', 'cut']) {
      host.addEventListener(type, (e) => e.stopPropagation());
    }

    els.hover = h('div', { class: 'aa-hover' });
    els.hoverLabel = h('div', { class: 'aa-hover-label' });
    els.selected = h('div', { class: 'aa-selected' });
    els.dragRect = h('div', { class: 'aa-dragrect' });
    els.pins = h('div', { class: 'aa-pins' });
    els.popLayer = h('div');
    els.panel = h('div', { class: 'aa-panel ui', role: 'dialog', 'aria-label': 'Annotate Anything' });
    els.toastLayer = h('div');
    shadow.append(els.hover, els.hoverLabel, els.selected, els.dragRect, els.pins, els.panel, els.popLayer, els.toastLayer);
    buildPanel();
    document.documentElement.append(host);
    // Top layer, when available, keeps the overlay above page dialogs and transformed ancestors.
    try {
      host.setAttribute('popover', 'manual');
      host.showPopover();
    } catch { /* z-index fallback */ }
  }

  function buildPanel() {
    els.unread = h('span', { class: 'aa-unread-badge', hidden: true });
    els.sub = h('span', { class: 'aa-sub' });
    els.textBtn = h('button', {
      class: 'aa-iconbtn aa-text-btn', title: 'Annotate selected text', 'aria-label': 'Annotate selected text', 'aria-pressed': 'false',
      onmousedown: (e) => e.preventDefault(), // keep the page's text selection
      onclick: onTextButton,
    }, icon('text'));
    els.collapseBtn = h('button', { class: 'aa-iconbtn aa-collapse', onclick: () => setCollapsed(!ui.collapsed) });
    const head = h('div', { class: 'aa-head' },
      h('div', { class: 'aa-title' }, h('span', { class: 'aa-live' }), 'Annotate', els.unread, els.sub),
      els.textBtn,
      h('button', { class: 'aa-iconbtn', title: 'Settings', 'aria-label': 'Settings', onclick: () => send('options:open') }, icon('gear')),
      els.collapseBtn,
      h('button', { class: 'aa-iconbtn aa-exit', title: 'Exit annotate mode (Esc)', 'aria-label': 'Exit annotate mode', onclick: () => deactivate() }, icon('close')),
    );
    els.tabDraft = h('button', { class: 'aa-tab', role: 'tab', 'data-tab': 'draft', onclick: () => setTab('draft') });
    els.tabThreads = h('button', { class: 'aa-tab', role: 'tab', 'data-tab': 'threads', onclick: () => setTab('threads') });
    els.tabs = h('div', { class: 'aa-tabs', role: 'tablist' }, els.tabDraft, els.tabThreads);

    // Draft view
    els.draftList = h('div', { class: 'aa-list' });
    els.note = h('textarea', {
      class: 'aa-field aa-overall-note', rows: '2', placeholder: 'Anything that applies to the whole batch',
      oninput: () => scheduleNoteSave(),
    });
    els.draftError = h('div', { class: 'aa-error aa-draft-error', role: 'alert', hidden: true });
    els.sendBtn = h('button', { class: 'aa-btn primary aa-send', onclick: onSend });
    els.draftView = h('div', { class: 'aa-view' },
      h('div', { class: 'aa-body' },
        els.draftList,
        h('div', {}, h('label', { class: 'aa-label' }, 'Overall note (optional)'), els.note),
        els.draftError),
      h('div', { class: 'aa-foot' }, h('div', { class: 'aa-grow aa-kbd aa-draft-hint' }), els.sendBtn),
    );

    // Threads view
    els.scopePage = h('button', { 'aria-pressed': 'true', onclick: () => setScope('page') }, 'This page');
    els.scopeSite = h('button', { 'aria-pressed': 'false', onclick: () => setScope('site') }, 'Whole site');
    els.allToggle = h('input', { type: 'checkbox', onchange: (e) => { ui.allStatuses = e.target.checked; refreshThreads(); } });
    els.threadsControls = h('div', { class: 'aa-controls' },
      h('div', { class: 'aa-seg' }, els.scopePage, els.scopeSite),
      h('label', { class: 'aa-toggle' }, els.allToggle, 'Show resolved'));
    els.threadList = h('div', { class: 'aa-list aa-thread-list' });
    els.threadsError = h('div', { class: 'aa-error aa-threads-error', role: 'alert', hidden: true });
    els.detail = h('div', { class: 'aa-detail', hidden: true });
    els.reply = h('textarea', {
      class: 'aa-field aa-reply-input', rows: '2', placeholder: 'Reply…',
      onkeydown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onReply(); } },
    });
    els.replyBtn = h('button', { class: 'aa-btn primary aa-reply-send', onclick: onReply }, 'Reply');
    els.replyBox = h('div', { class: 'aa-reply' }, els.reply,
      h('div', { class: 'aa-reply-row' }, h('span', { class: 'aa-kbd' }, `${IS_MAC ? '⌘' : 'Ctrl'}+Enter to send`), els.replyBtn));
    els.threadsBody = h('div', { class: 'aa-body' }, els.threadsControls, els.threadsError, els.threadList, els.detail);
    els.threadsView = h('div', { class: 'aa-view', hidden: true }, els.threadsBody);

    els.content = h('div', { class: 'aa-content' },
      els.tabs, els.draftView, els.threadsView);
    els.panel.append(head, els.content);
  }

  // ---------------------------------------------------------------------------
  // Rendering

  function pageItems() {
    return drafts.items.map((it, i) => ({ it, n: i + 1 })).filter(({ it }) => it.page_url === location.href);
  }

  function renderPanel() {
    if (!host) return;
    els.panel.classList.toggle('collapsed', ui.collapsed);
    els.content.hidden = ui.collapsed;
    els.collapseBtn.replaceChildren(icon(ui.collapsed ? 'chevronUp' : 'chevronDown'));
    els.collapseBtn.title = ui.collapsed ? 'Expand' : 'Collapse';
    els.collapseBtn.setAttribute('aria-label', els.collapseBtn.title);
    els.textBtn.setAttribute('aria-pressed', String(ui.textMode));

    const unread = threads.filter((t) => t.unread).length;
    els.unread.hidden = unread === 0;
    els.unread.textContent = unread === 1 ? '1 new reply' : `${unread} new replies`;
    els.unread.title = 'Threads with agent replies you have not opened';
    els.sub.textContent = ui.collapsed && drafts.items.length ? `· ${drafts.items.length} draft${drafts.items.length === 1 ? '' : 's'}` : '';

    els.tabDraft.replaceChildren('Draft', h('span', { class: 'aa-count' }, String(drafts.items.length)));
    els.tabThreads.replaceChildren('Threads', h('span', { class: `aa-count${unread ? ' hot' : ''}` }, String(unread || threads.length)));
    els.tabDraft.setAttribute('aria-selected', String(ui.tab === 'draft'));
    els.tabThreads.setAttribute('aria-selected', String(ui.tab === 'threads'));
    els.draftView.hidden = ui.tab !== 'draft';
    els.threadsView.hidden = ui.tab !== 'threads';
    renderDrafts();
    renderThreads();
  }

  function renderDrafts() {
    const items = drafts.items;
    if (!items.length) {
      els.draftList.replaceChildren(h('div', { class: 'aa-empty' },
        'Click an element or drag across an area to add a note. Use the Text button to note selected text. Esc exits.'));
    } else {
      els.draftList.replaceChildren(...items.map((it, i) => {
        const here = it.page_url === location.href;
        return h('div', { class: 'aa-item aa-draft-item', 'data-id': it.id },
          h('span', { class: 'aa-num', 'data-kind': it.kind }, String(i + 1)),
          h('div', {
            class: 'aa-item-main', role: 'button', tabindex: '0', title: here ? 'Show on page' : 'On another page',
            onclick: () => { if (here) revealDraft(it); },
            onkeydown: (e) => { if (e.key === 'Enter' && here) revealDraft(it); },
          },
          h('div', { class: 'aa-item-meta' },
            h('span', { class: 'aa-tag', 'data-kind': it.kind }, KIND_LABEL[it.kind] || it.kind),
            h('span', { class: 'aa-path', title: it.page_url }, here ? 'This page' : pathOf(it.page_url))),
          h('div', { class: 'aa-item-text' }, it.body),
          it.no_shot === 'tab_changed' ? h('div', { class: 'aa-noshot' }, 'no screenshot \u2014 tab changed') : null),
          h('div', { class: 'aa-item-actions' },
            h('button', { class: 'aa-iconbtn aa-edit', title: 'Edit', 'aria-label': 'Edit', disabled: ui.sending, onclick: () => editDraft(it) }, icon('edit')),
            h('button', { class: 'aa-iconbtn aa-delete', title: 'Delete', 'aria-label': 'Delete', disabled: ui.sending, onclick: () => deleteDraft(it) }, icon('trash'))));
      }));
    }
    if (document.activeElement !== host || shadow.activeElement !== els.note) els.note.value = drafts.note || '';
    els.note.disabled = ui.sending;
    const n = items.length;
    els.sendBtn.textContent = ui.sending ? 'Sending…' : `Send ${n}`;
    els.sendBtn.disabled = ui.sending || n === 0;
    const pages = new Set(items.map((i) => i.page_url)).size;
    shadow.querySelector('.aa-draft-hint').textContent = n ? (pages > 1 ? `${n} notes across ${pages} pages` : `${n} note${n === 1 ? '' : 's'} ready`) : '';
    els.draftError.hidden = !ui.draftError;
    els.draftError.replaceChildren(...errorContent(ui.draftError));
    renderPins();
  }

  // Errors are {text, settings}; `settings` means the fix is in the options page.
  function errOf(res, fallback) {
    return { text: (res && res.error) || fallback || 'Something went wrong.', settings: Boolean(res && res.settings) };
  }
  function errorContent(err) {
    if (!err) return [];
    const parts = [err.text];
    if (err.settings) {
      parts.push(' ', h('button', { onclick: () => send('options:open') }, 'Open settings'));
    }
    return parts;
  }

  function renderPins() {
    if (!host) return;
    els.pins.replaceChildren(...pageItems().map(({ it, n }) => h('button', {
      class: 'aa-pin ui', 'data-kind': it.kind, 'data-id': it.id, title: `${KIND_LABEL[it.kind]}: ${squash(it.body, 80)}`,
      onclick: () => { setCollapsed(false); setTab('draft'); flashItem(it.id); },
    }, String(n))));
    positionPins();
  }

  function draftViewRect(it) {
    const t = it.target || {};
    if (t.type === 'element' && t.selector) {
      try {
        const el = document.querySelector(t.selector);
        if (el) return el.getBoundingClientRect();
      } catch { /* fall back to stored rect */ }
    }
    if (t.rect) return new DOMRect(t.rect.x - window.scrollX, t.rect.y - window.scrollY, t.rect.width, t.rect.height);
    return null;
  }

  function positionPins() {
    if (!host) return;
    const byId = new Map(drafts.items.map((it) => [it.id, it]));
    for (const pin of els.pins.children) {
      const r = draftViewRect(byId.get(pin.dataset.id));
      const visible = r && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
      pin.style.display = visible ? 'flex' : 'none';
      if (visible) {
        pin.style.left = `${Math.max(12, Math.min(window.innerWidth - 12, r.left))}px`;
        pin.style.top = `${Math.max(12, Math.min(window.innerHeight - 12, r.top))}px`;
      }
    }
  }

  function placeBox(box, r, show = true) {
    if (!r || !show) { box.style.display = 'none'; return; }
    box.style.display = 'block';
    box.style.left = `${r.left}px`;
    box.style.top = `${r.top}px`;
    box.style.width = `${r.width}px`;
    box.style.height = `${r.height}px`;
  }

  function renderHover() {
    if (!host) return;
    const show = hoverEl && !popover && !drag && !ui.textMode && hoverEl.isConnected;
    const r = show ? hoverEl.getBoundingClientRect() : null;
    placeBox(els.hover, r, show);
    if (show) {
      els.hoverLabel.style.display = 'block';
      els.hoverLabel.textContent = hoverEl.localName + (hoverEl.id ? `#${hoverEl.id}` : '');
      const top = r.top - 22 >= 0 ? r.top - 22 : Math.min(r.bottom + 4, window.innerHeight - 22);
      els.hoverLabel.style.left = `${Math.max(0, Math.min(r.left, window.innerWidth - 200))}px`;
      els.hoverLabel.style.top = `${top}px`;
    } else {
      els.hoverLabel.style.display = 'none';
    }
  }

  // ---------------------------------------------------------------------------
  // Popover (add or edit)

  function openPopover(selection, opts = {}) {
    closePopover();
    hoverEl = null;
    renderHover();
    const mode = opts.draft ? 'edit' : 'add';
    let kind = opts.draft ? opts.draft.kind : 'fix';
    const body = h('textarea', {
      class: 'aa-field aa-body-input', rows: '3', 'aria-label': 'Note',
      onkeydown: (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commitPopover(); }
      },
      oninput: () => { addBtn.disabled = !body.value.trim(); },
    });
    body.value = opts.draft ? opts.draft.body : '';
    const chips = KINDS.map((k) => h('button', {
      class: 'aa-chip', 'data-kind': k.id, 'aria-pressed': String(k.id === kind), type: 'button',
      onclick: () => {
        kind = k.id;
        chips.forEach((c) => c.setAttribute('aria-pressed', String(c.dataset.kind === kind)));
        body.placeholder = k.placeholder;
        body.focus();
      },
    }, k.label));
    body.placeholder = KINDS.find((k) => k.id === kind).placeholder;
    const addBtn = h('button', { class: 'aa-btn primary aa-add', onclick: () => commitPopover() }, mode === 'edit' ? 'Save' : 'Add');
    addBtn.disabled = !body.value.trim();
    const error = h('div', { class: 'aa-error aa-pop-error', role: 'alert', hidden: true });
    const el = h('div', { class: 'aa-popover ui', role: 'dialog', 'aria-label': mode === 'edit' ? 'Edit note' : 'New note' },
      h('div', { class: 'aa-pop-title' },
        h('strong', {}, mode === 'edit' ? 'Edit note' : 'New note'),
        h('span', { class: 'aa-pop-target', title: selection ? selection.label : '' }, selection ? selection.label : '')),
      h('div', { class: 'aa-chips', role: 'group', 'aria-label': 'Kind' }, chips),
      body,
      error,
      h('div', { class: 'aa-pop-foot' },
        h('span', { class: 'aa-kbd' }, `${IS_MAC ? '⌘' : 'Ctrl'}+Enter to ${mode === 'edit' ? 'save' : 'add'}`),
        h('button', { class: 'aa-btn aa-cancel', onclick: () => closePopover() }, 'Cancel'),
        addBtn));
    popover = { el, selection, mode, draft: opts.draft || null, body, error, addBtn, busy: false, getKind: () => kind };
    els.popLayer.replaceChildren(el);
    positionPopover();
    body.focus({ preventScroll: true });
    setTimeout(() => { if (popover && popover.body === body) body.focus({ preventScroll: true }); }, 0);
  }

  function positionPopover() {
    if (!popover) return;
    const r = popover.selection ? popover.selection.viewRect() : null;
    placeBox(els.selected, r, Boolean(r));
    const el = popover.el;
    const w = el.offsetWidth || 368, hgt = el.offsetHeight || 200;
    const vw = window.innerWidth, vh = window.innerHeight;
    let left, top;
    if (r) {
      left = Math.min(Math.max(8, r.left), vw - w - 8);
      if (r.bottom + 10 + hgt <= vh) top = r.bottom + 10;
      else if (r.top - 10 - hgt >= 0) top = r.top - 10 - hgt;
      else top = Math.min(Math.max(8, r.top + 10), vh - hgt - 8);
    } else {
      left = (vw - w) / 2;
      top = Math.max(8, (vh - hgt) / 3);
    }
    el.style.left = `${Math.max(8, left)}px`;
    el.style.top = `${Math.max(8, top)}px`;
  }

  function closePopover() {
    if (!popover) return;
    popover = null;
    els.popLayer.replaceChildren();
    placeBox(els.selected, null, false);
    renderHover();
  }

  function shakePopover() {
    if (!popover) return;
    const el = popover.el;
    el.classList.remove('shake');
    void el.offsetWidth;
    el.classList.add('shake');
    popover.body.focus();
  }

  async function commitPopover() {
    if (!popover || popover.busy) return;
    const pop = popover;
    const text = pop.body.value.trim();
    if (!text) { shakePopover(); return; }
    const kind = pop.getKind();
    pop.busy = true;
    pop.addBtn.disabled = true;
    pop.error.hidden = true;
    // The popover stays open until the extension confirms the save, so typed text is
    // never lost to a failure.
    const fail = (res) => {
      pop.busy = false;
      pop.addBtn.disabled = !pop.body.value.trim();
      if (popover !== pop) return;
      pop.error.replaceChildren(...errorContent(errOf(res, 'Could not save the note.')));
      pop.error.hidden = false;
    };
    if (pop.mode === 'edit') {
      if (ui.sending) { fail({ error: 'A send is in progress. Edit again once it finishes.' }); return; }
      const res = await send('drafts:update', { id: pop.draft.id, kind, body: text });
      if (!res.ok) { fail(res); return; }
      if (popover === pop) closePopover();
      applyDraftResult(res);
      return;
    }
    const sel = pop.selection;
    const target = sel.target();
    const vr = sel.viewRect();
    const capture = {
      rect: { x: vr.left, y: vr.top, width: vr.width, height: vr.height },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      visual: visualInfo(),
    };
    // Hide the overlay (popover included) for the captured frame.
    host.style.setProperty('display', 'none', 'important');
    await nextFrame();
    await nextFrame();
    const res = await send('drafts:add', {
      item: { kind, body: text, page_url: location.href, page_title: document.title, target },
      capture,
    });
    if (host) host.style.setProperty('display', 'block', 'important');
    if (!res.ok) { fail(res); return; }
    if (popover === pop) closePopover();
    applyDraftResult(res);
    if (res.shotError) toast(res.shotError);
  }

  function applyDraftResult(res) {
    if (res && res.ok && res.drafts) {
      drafts = res.drafts;
      ui.draftError = null;
    } else if (res && !res.ok) {
      ui.draftError = errOf(res);
    }
    renderPanel();
  }

  // ---------------------------------------------------------------------------
  // Draft actions

  function revealDraft(it) {
    const r = draftViewRect(it);
    if (!r) return;
    const y = r.top + window.scrollY - window.innerHeight / 3;
    window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
    setTimeout(() => {
      const rr = draftViewRect(it);
      if (!rr || popover) return;
      placeBox(els.selected, rr, true);
      setTimeout(() => { if (!popover) placeBox(els.selected, null, false); }, 1200);
    }, 350);
  }

  function editDraft(it) {
    if (ui.sending) return;
    const here = it.page_url === location.href;
    const selection = here ? {
      label: squash(it.target && (it.target.selected_text || it.target.text_snippet) || (it.target && it.target.type) || '', 60),
      viewRect: () => draftViewRect(it),
    } : { label: pathOf(it.page_url), viewRect: () => null };
    openPopover(selection, { draft: it });
  }

  async function deleteDraft(it) {
    if (ui.sending) return;
    const res = await send('drafts:delete', { id: it.id });
    applyDraftResult(res);
  }

  function flashItem(id) {
    const node = els.draftList.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!node) return;
    node.scrollIntoView({ block: 'nearest' });
    node.classList.add('flash');
    setTimeout(() => node.classList.remove('flash'), 1200);
  }

  let noteTimer = null;
  function scheduleNoteSave() {
    clearTimeout(noteTimer);
    noteTimer = setTimeout(saveNote, 400);
  }
  async function saveNote() {
    clearTimeout(noteTimer);
    noteTimer = null;
    const res = await send('drafts:note', { note: els.note.value });
    if (res.ok) drafts = res.drafts;
  }

  async function onSend() {
    if (ui.sending) return;
    if (noteTimer) await saveNote();
    ui.sending = true;
    ui.draftError = null;
    renderDrafts();
    const res = await send('drafts:send');
    ui.sending = false;
    if (res.ok) {
      drafts = res.drafts;
      const n = res.result && res.result.annotation_ids ? res.result.annotation_ids.length : 0;
      toast(`Sent ${n} note${n === 1 ? '' : 's'} to the hub.`);
      refreshThreads();
    } else {
      // Earlier parts may have gone through before a later one failed.
      if (res.drafts) drafts = res.drafts;
      const err = errOf(res, 'Send failed.');
      if (res.total > 1) err.text += ` Sent ${res.sent || 0} of ${res.total} notes; the rest are still drafts.`;
      ui.draftError = err;
    }
    renderPanel();
  }

  async function loadDrafts() {
    const res = await send('drafts:get');
    if (res.ok) drafts = res.drafts;
    else ui.draftError = errOf(res);
    renderPanel();
  }

  // ---------------------------------------------------------------------------
  // Threads

  function visibleThreads() {
    return ui.scope === 'page' ? threads.filter((t) => t.page_url === location.href) : threads;
  }

  function renderThreads() {
    if (!host) return;
    els.scopePage.setAttribute('aria-pressed', String(ui.scope === 'page'));
    els.scopeSite.setAttribute('aria-pressed', String(ui.scope === 'site'));
    els.allToggle.checked = ui.allStatuses;
    els.threadsError.hidden = !ui.threadsError;
    els.threadsError.replaceChildren(...errorContent(ui.threadsError));
    const showDetail = Boolean(ui.openThreadId);
    els.threadsControls.hidden = showDetail;
    els.threadList.hidden = showDetail;
    els.detail.hidden = !showDetail;
    if (showDetail) { renderDetail(); return; }
    const list = visibleThreads();
    if (!list.length) {
      els.threadList.replaceChildren(h('div', { class: 'aa-empty' },
        ui.loadingThreads && !threads.length ? 'Loading…'
          : ui.scope === 'page' ? 'No threads on this page yet.' : 'No threads on this site yet.'));
      return;
    }
    els.threadList.replaceChildren(...list.map((t) => {
      const preview = t.last_agent_message;
      const previewText = preview && typeof preview === 'object' ? preview.body : preview;
      const previewAuthor = preview && typeof preview === 'object' ? preview.author : null;
      return h('button', { class: 'aa-item aa-thread-item', 'data-id': t.id, onclick: () => openThread(t.id) },
        h('div', { class: 'aa-item-main' },
          h('div', { class: 'aa-item-meta' },
            h('span', { class: 'aa-tag', 'data-kind': t.kind }, KIND_LABEL[t.kind] || t.kind),
            h('span', { class: 'aa-status', 'data-status': t.status }, STATUS_LABEL[t.status] || t.status),
            t.unread ? h('span', { class: 'aa-dot aa-unread-dot', title: 'New agent reply' }) : null,
            h('span', { class: 'aa-path' }, ui.scope === 'site' ? pathOf(t.page_url) : ago(t.last_message_at || t.created_at))),
          h('div', { class: 'aa-item-text' }, t.body),
          previewText ? h('div', { class: 'aa-agent-preview' }, previewAuthor ? h('b', {}, `${previewAuthor}: `) : null, previewText) : null,
          t.message_count ? h('div', { class: 'aa-path' }, `${t.message_count} message${t.message_count === 1 ? '' : 's'}`) : null));
    }));
  }

  function renderDetail() {
    const a = threadDetail;
    if (!a || a.id !== ui.openThreadId) {
      els.detail.replaceChildren(
        h('button', { class: 'aa-btn aa-back', onclick: closeThread }, icon('back'), 'All threads'),
        h('div', { class: 'aa-empty' }, 'Loading…'));
      return;
    }
    const msgs = (a.messages || []).map((m) => h('div', { class: `aa-msg ${m.role === 'agent' ? 'agent' : 'human'}`, 'data-role': m.role },
      h('div', { class: 'aa-msg-meta' },
        h('span', { class: 'aa-msg-author' }, m.author || (m.role === 'agent' ? 'agent' : 'you')),
        m.role === 'agent' ? h('span', { class: 'aa-role' }, 'Agent') : null,
        h('span', {}, ago(m.created_at))),
      h('div', { class: 'aa-msg-body' }, m.body)));
    els.detail.replaceChildren(
      h('div', { class: 'aa-detail-head' },
        h('button', { class: 'aa-iconbtn aa-back', title: 'All threads', 'aria-label': 'All threads', onclick: closeThread }, icon('back')),
        h('span', { class: 'aa-tag', 'data-kind': a.kind }, KIND_LABEL[a.kind] || a.kind),
        h('span', { class: 'aa-status', 'data-status': a.status }, STATUS_LABEL[a.status] || a.status),
        h('span', { class: 'aa-path', title: a.page_url }, pathOf(a.page_url))),
      h('div', {},
        h('div', { class: 'aa-msg-meta' }, h('span', { class: 'aa-msg-author' }, a.author || 'gar'), h('span', {}, ago(a.created_at))),
        h('div', { class: 'aa-note' }, a.body)),
      h('div', { class: 'aa-msgs' }, msgs.length ? msgs : h('div', { class: 'aa-empty' }, 'No replies yet.')),
      els.replyBox);
  }

  async function refreshThreads() {
    if (!active) return;
    ui.loadingThreads = true;
    const res = await send('threads:list', { all: ui.allStatuses });
    ui.loadingThreads = false;
    if (!active) return;
    if (res.ok) {
      threads = res.annotations || [];
      ui.threadsError = null;
    } else {
      ui.threadsError = errOf(res);
    }
    if (ui.openThreadId) {
      const d = await send('thread:get', { id: ui.openThreadId });
      if (d.ok && ui.openThreadId === d.annotation.id) {
        threadDetail = d.annotation;
        const t = threads.find((x) => x.id === d.annotation.id);
        if (t) t.unread = false;
      }
    }
    renderPanel();
  }

  async function openThread(id) {
    ui.openThreadId = id;
    threadDetail = null;
    els.reply.value = '';
    renderPanel();
    const d = await send('thread:get', { id });
    if (ui.openThreadId !== id) return;
    if (d.ok) {
      threadDetail = d.annotation;
      const t = threads.find((x) => x.id === id);
      if (t) t.unread = false;
      ui.threadsError = null;
      if (d.annotation.page_url === location.href) revealDraft({ target: d.annotation.target });
    } else {
      ui.threadsError = errOf(d);
    }
    renderPanel();
  }

  function closeThread() {
    ui.openThreadId = null;
    threadDetail = null;
    renderPanel();
  }

  async function onReply() {
    const id = ui.openThreadId;
    const body = els.reply.value.trim();
    if (!id || !body) { els.reply.focus(); return; }
    els.replyBtn.disabled = true;
    const res = await send('thread:reply', { id, body });
    els.replyBtn.disabled = false;
    if (res.ok) {
      els.reply.value = '';
      if (threadDetail && threadDetail.id === id) {
        threadDetail.messages = [...(threadDetail.messages || []), res.message];
        if (threadDetail.status === 'resolved' || threadDetail.status === 'wontfix') threadDetail.status = 'open';
      }
      ui.threadsError = null;
      renderPanel();
      refreshThreads();
    } else {
      ui.threadsError = errOf(res);
      renderPanel();
    }
  }

  function setScope(scope) { ui.scope = scope; renderPanel(); }
  function setTab(tab) {
    ui.tab = tab;
    renderPanel();
    if (tab === 'threads') refreshThreads();
  }
  function setCollapsed(c) {
    ui.collapsed = c;
    renderPanel();
    if (!c) refreshThreads();
  }

  function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (active && !ui.collapsed && document.visibilityState === 'visible') refreshThreads();
    }, POLL_MS);
  }

  // ---------------------------------------------------------------------------
  // Toasts

  function toast(text) {
    if (!host) return;
    const t = h('div', { class: 'aa-toast ui', role: 'status' }, text);
    els.toastLayer.replaceChildren(t);
    setTimeout(() => { if (t.isConnected) t.remove(); }, 3200);
  }

  // ---------------------------------------------------------------------------
  // Text mode

  function onTextButton() {
    const st = currentTextSelection();
    if (st) { setTextMode(false); openPopover(textSelection(st)); return; }
    setTextMode(!ui.textMode);
    if (ui.textMode) toast('Select some text on the page.');
  }
  function setTextMode(on) {
    ui.textMode = on;
    setPageCursor(on ? 'text' : 'crosshair');
    hoverEl = null;
    renderHover();
    if (host) els.textBtn.setAttribute('aria-pressed', String(on));
  }

  // ---------------------------------------------------------------------------
  // Page event interception

  function isOurs(e) {
    return Boolean(host) && e.composedPath().includes(host);
  }

  // Stops a page event from reaching the page's own handlers and default actions.
  function intercept(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }
  // Pointer events: stop page handlers but keep the default so mouse events still follow.
  function shield(e) {
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  const FRAME_SELECTOR = 'iframe, frame, embed, object';
  function elementFrom(e) {
    // Frames are click-through in annotate mode, so find one under the pointer ourselves.
    let frame = null, best = Infinity;
    for (const f of document.querySelectorAll(FRAME_SELECTOR)) {
      const r = f.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) continue;
      if (r.width * r.height <= best) { best = r.width * r.height; frame = f; }
    }
    if (frame) return frame;
    let t = e.target;
    if (t && t.nodeType !== 1) t = t.parentElement;
    return t && t.nodeType === 1 ? t : null;
  }

  function onPointer(e) {
    if (isOurs(e)) return;
    shield(e);
  }

  function onMouseDown(e) {
    if (isOurs(e)) return;
    if (ui.textMode) { shield(e); return; }
    intercept(e);
    if (e.button !== 0) return;
    if (popover && popover.body.value.trim()) { shakePopover(); return; }
    drag = { x: e.clientX, y: e.clientY, el: elementFrom(e), moved: false };
  }

  function onMouseMove(e) {
    if (drag) {
      if (!(e.buttons & 1)) { drag = null; placeBox(els.dragRect, null, false); return; }
      shield(e);
      if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > DRAG_THRESHOLD) {
        drag.moved = true;
        closePopover();
        renderHover();
      }
      if (drag.moved) placeBox(els.dragRect, dragRect(e), true);
      return;
    }
    if (isOurs(e) || popover || ui.textMode) {
      if (hoverEl) { hoverEl = null; renderHover(); }
      return;
    }
    const el = elementFrom(e);
    if (el !== hoverEl) { hoverEl = el; renderHover(); }
  }

  function dragRect(e) {
    return rectBetween(drag, e);
  }

  function onMouseUp(e) {
    if (ui.textMode && !isOurs(e)) {
      shield(e);
      setTimeout(() => {
        const st = currentTextSelection();
        if (st) { setTextMode(false); openPopover(textSelection(st)); }
      }, 0);
      return;
    }
    if (!drag) { if (!isOurs(e)) intercept(e); return; }
    intercept(e);
    const d = drag;
    drag = null;
    placeBox(els.dragRect, null, false);
    if (d.moved) {
      openPopover(areaSelection(docRect(rectBetween(d, e))));
    } else if (d.el && !isOurs(e)) {
      openPopover(elementSelection(d.el));
    }
  }

  function rectBetween(d, e) {
    const x = Math.min(d.x, e.clientX), y = Math.min(d.y, e.clientY);
    return new DOMRect(x, y, Math.abs(e.clientX - d.x), Math.abs(e.clientY - d.y));
  }

  function onClick(e) {
    if (isOurs(e)) return;
    intercept(e);
  }

  function onKeyDown(e) {
    if (e.key !== 'Escape') return;
    if (popover) {
      intercept(e);
      if (popover.body.value.trim()) shakePopover(); // never discard typed text; Cancel does that
      else closePopover();
      return;
    }
    if (ui.textMode) { intercept(e); setTextMode(false); return; }
    intercept(e);
    deactivate();
  }

  function onViewportChange() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      if (!host) return;
      positionPins();
      renderHover();
      positionPopover();
    });
  }

  function onFocus() {
    if (active) loadDrafts();
  }

  const LISTENERS = [
    ['mousedown', onMouseDown], ['mouseup', onMouseUp], ['click', onClick], ['dblclick', onClick], ['auxclick', onClick],
    ['pointerdown', onPointer], ['pointerup', onPointer], ['dragstart', onClick],
    ['mousemove', onMouseMove], ['keydown', onKeyDown],
  ];

  // ---------------------------------------------------------------------------
  // Mode lifecycle

  function activate() {
    if (active) return;
    active = true;
    buildHost();
    for (const [type, fn] of LISTENERS) window.addEventListener(type, fn, true);
    window.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
    window.addEventListener('resize', onViewportChange, { passive: true });
    window.addEventListener('focus', onFocus);
    setPageCursor('crosshair');
    lastHref = location.href;
    hrefTimer = setInterval(() => {
      if (location.href !== lastHref) { lastHref = location.href; renderPanel(); }
    }, 1000);
    startPolling();
    renderPanel();
    loadDrafts();
    if (!ui.collapsed) refreshThreads();
  }

  function deactivate() {
    if (!active) return;
    if (noteTimer) saveNote();
    active = false;
    for (const [type, fn] of LISTENERS) window.removeEventListener(type, fn, true);
    window.removeEventListener('scroll', onViewportChange, { capture: true });
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('focus', onFocus);
    clearInterval(pollTimer);
    clearInterval(hrefTimer);
    removePageCursor();
    popover = null;
    drag = null;
    hoverEl = null;
    ui.textMode = false;
    if (host) host.remove();
    host = null;
    shadow = null;
    els = {};
  }

  function toggle() {
    if (!active) { activate(); annotateSelectionIfAny(); return; }
    if (annotateSelectionIfAny()) return;
    deactivate();
  }

  function annotateSelectionIfAny() {
    const st = currentTextSelection();
    if (!st) return false;
    openPopover(textSelection(st));
    return true;
  }

  window[INSTANCE] = { toggle };
  toggle();
})();
