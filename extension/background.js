// Annotate Anything — service worker.
// Owns every hub request (adds the bearer header), the drafts store, screenshots
// (captureVisibleTab + crop) and injection of the overlay. Content scripts talk to it
// through a fixed set of message types and never receive the token.

const DEFAULT_SETTINGS = {
  hubUrl: 'https://omarchy.tail8dc11e.ts.net:4477',
  token: '',
  author: 'gar',
};
const KINDS = ['fix', 'question', 'discuss', 'research'];
const PAD = 24;
const MAX_SIDE = 1600;

// Settings (including the token) live in storage.local. Restrict it to extension pages
// and this worker so injected content scripts cannot read it.
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});

// ---------------------------------------------------------------------------
// Toggle annotate mode. The toolbar button and the keyboard command both call this.

async function toggleAnnotate(tab) {
  if (!tab || tab.id == null) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
  } catch (err) {
    // chrome:// pages, the Web Store and similar cannot be scripted.
    await chrome.action.setBadgeBackgroundColor({ color: '#b4232c', tabId: tab.id }).catch(() => {});
    await chrome.action.setBadgeText({ text: '!', tabId: tab.id }).catch(() => {});
    await chrome.action.setTitle({ title: `Annotate Anything can't run here: ${err.message}`, tabId: tab.id }).catch(() => {});
    setTimeout(() => chrome.action.setBadgeText({ text: '', tabId: tab.id }).catch(() => {}), 3000);
  }
}

chrome.action.onClicked.addListener((tab) => toggleAnnotate(tab));
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'toggle-annotate') toggleAnnotate(tab);
});

// ---------------------------------------------------------------------------
// Settings and hub requests

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

class HubError extends Error {
  constructor(message, status = 0, code = 'hub') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function hubFetch(method, path, body, override) {
  const s = override ? { ...(await getSettings()), ...override } : await getSettings();
  if (!s.hubUrl) throw new HubError('Set the hub URL in Options.', 0, 'not_configured');
  if (!s.token) throw new HubError('Add your hub token in Options.', 0, 'not_configured');
  const url = s.hubUrl.replace(/\/+$/, '') + path;
  const headers = { Authorization: `Bearer ${s.token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new HubError(`Can't reach the hub at ${s.hubUrl}.`, 0, 'unreachable');
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
  if (!res.ok) {
    const detail = data && data.error ? data.error : res.statusText || 'request failed';
    if (res.status === 401) throw new HubError('The hub rejected the token (401). Check it in Options.', 401, 'auth');
    throw new HubError(`Hub error ${res.status}: ${detail}`, res.status);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Screenshots: stored in IndexedDB (storage.local has a 10 MB quota).

let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('annotate-anything', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('shots');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
async function idb(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction('shots', mode);
    const req = fn(tx.objectStore('shots'));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}
const shotPut = (id, b64) => idb('readwrite', (s) => s.put(b64, id));
const shotGet = (id) => idb('readonly', (s) => s.get(id));
const shotDel = (ids) => idb('readwrite', (s) => { ids.forEach((id) => s.delete(id)); return null; });

// captureVisibleTab is rate limited (2 calls/s); keep captures spaced out.
let lastCapture = 0;
let captureChain = Promise.resolve();
function captureTab(windowId) {
  const run = async () => {
    const wait = lastCapture + 550 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCapture = Date.now();
    return chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  };
  const p = captureChain.then(run, run);
  captureChain = p.catch(() => {});
  return p;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// rect is in viewport CSS pixels; viewport is {width, height} in CSS pixels.
async function captureCrop(windowId, rect, viewport) {
  const dataUrl = await captureTab(windowId);
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  try {
    const scale = bmp.width / viewport.width; // device pixels per CSS pixel, as captured
    const x0 = Math.max(0, rect.x - PAD), y0 = Math.max(0, rect.y - PAD);
    const x1 = Math.min(viewport.width, rect.x + rect.width + PAD);
    const y1 = Math.min(viewport.height, rect.y + rect.height + PAD);
    if (x1 - x0 < 1 || y1 - y0 < 1) return null;
    const sx = Math.round(x0 * scale), sy = Math.round(y0 * scale);
    const sw = Math.min(bmp.width - sx, Math.round((x1 - x0) * scale));
    const sh = Math.min(bmp.height - sy, Math.round((y1 - y0) * scale));
    if (sw < 1 || sh < 1) return null;
    const k = Math.min(1, MAX_SIDE / Math.max(sw, sh));
    const ow = Math.max(1, Math.round(sw * k)), oh = Math.max(1, Math.round(sh * k));
    const canvas = new OffscreenCanvas(ow, oh);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, ow, oh);
    const out = await canvas.convertToBlob({ type: 'image/png' });
    return bytesToBase64(new Uint8Array(await out.arrayBuffer()));
  } finally {
    bmp.close();
  }
}

// ---------------------------------------------------------------------------
// Drafts: storage.local key `drafts:<origin>` → {note, items:[...]}. Mutations are
// serialised so two tabs of one origin cannot interleave read-modify-write.

let draftsChain = Promise.resolve();
function withDrafts(origin, mutate) {
  const run = async () => {
    const key = `drafts:${origin}`;
    const got = await chrome.storage.local.get(key);
    const cur = got[key] || { note: '', items: [] };
    const next = mutate ? await mutate(cur) : cur;
    if (mutate) {
      if (!next.items.length && !next.note) await chrome.storage.local.remove(key);
      else await chrome.storage.local.set({ [key]: next });
    }
    return publicDrafts(next);
  };
  const p = draftsChain.then(run, run);
  draftsChain = p.catch(() => {});
  return p;
}
function publicDrafts(d) {
  return { note: d.note || '', items: d.items };
}

function clampText(s, max) {
  return String(s == null ? '' : s).slice(0, max);
}

async function addDraft(origin, sender, msg) {
  const item = msg.item || {};
  if (!KINDS.includes(item.kind)) throw new HubError('Unknown kind.');
  const id = `d_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  let shotError = null;
  let hasShot = false;
  if (msg.capture && sender.tab) {
    try {
      const b64 = await captureCrop(sender.tab.windowId, msg.capture.rect, msg.capture.viewport);
      if (b64) { await shotPut(id, b64); hasShot = true; }
    } catch (err) {
      shotError = `Screenshot failed: ${err.message || err}`;
    }
  }
  const draft = {
    id,
    created_at: new Date().toISOString(),
    page_url: clampText(item.page_url, 4000),
    page_title: clampText(item.page_title, 500),
    kind: item.kind,
    body: clampText(item.body, 20000),
    target: item.target || { type: 'page' },
    has_screenshot: hasShot,
  };
  const drafts = await withDrafts(origin, (d) => ({ ...d, items: [...d.items, draft] }));
  return { drafts, id, shotError };
}

async function sendDrafts(origin) {
  const s = await getSettings();
  // Read the current drafts without holding the lock during the network call.
  const drafts = await withDrafts(origin);
  if (!drafts.items.length) throw new HubError('Nothing to send.');
  const annotations = [];
  for (const it of drafts.items) {
    const a = { kind: it.kind, body: it.body, page_url: it.page_url, page_title: it.page_title, target: it.target };
    if (it.has_screenshot) {
      const b64 = await shotGet(it.id);
      if (b64) a.screenshot_png_base64 = b64;
    }
    annotations.push(a);
  }
  const payload = { author: s.author || 'gar', annotations };
  if (drafts.note && drafts.note.trim()) payload.note = drafts.note.trim();
  const result = await hubFetch('POST', '/api/batches', payload);
  const sentIds = new Set(drafts.items.map((i) => i.id));
  const left = await withDrafts(origin, (d) => ({
    note: d.items.every((i) => sentIds.has(i.id)) ? '' : d.note,
    items: d.items.filter((i) => !sentIds.has(i.id)),
  }));
  await shotDel([...sentIds]).catch(() => {});
  return { result, drafts: left };
}

// ---------------------------------------------------------------------------
// Threads

async function getSeen() {
  const { seen } = await chrome.storage.local.get('seen');
  return seen || {};
}
async function markSeen(id, at) {
  const seen = await getSeen();
  if (!seen[id] || seen[id] < at) {
    seen[id] = at;
    await chrome.storage.local.set({ seen });
  }
}

const ANNOTATION_ID = /^an_[a-z0-9]{1,40}$/;

async function listThreads(origin, all) {
  const q = new URLSearchParams({ origin, limit: '200' });
  if (!all) q.set('status', 'open,acknowledged');
  const data = await hubFetch('GET', `/api/annotations?${q}`);
  const seen = await getSeen();
  const items = (data && data.annotations) || [];
  for (const a of items) {
    a.unread = Boolean(a.last_agent_message) && (!seen[a.id] || (a.last_message_at && a.last_message_at > seen[a.id]));
  }
  return { annotations: items };
}

async function getThread(id) {
  if (!ANNOTATION_ID.test(id)) throw new HubError('Bad annotation id.');
  const a = await hubFetch('GET', `/api/annotations/${id}`);
  const msgs = a.messages || [];
  const last = msgs.length ? msgs[msgs.length - 1].created_at : a.updated_at || a.created_at;
  if (last) await markSeen(id, last);
  return a;
}

async function replyThread(id, body) {
  if (!ANNOTATION_ID.test(id)) throw new HubError('Bad annotation id.');
  const text = clampText(body, 20000).trim();
  if (!text) throw new HubError('Write a reply first.');
  const s = await getSettings();
  const msg = await hubFetch('POST', `/api/annotations/${id}/messages`, { body: text, author: s.author || 'gar', role: 'human' });
  if (msg && msg.created_at) await markSeen(id, msg.created_at);
  return msg;
}

// ---------------------------------------------------------------------------
// Messages

function senderOrigin(sender) {
  if (sender.origin && sender.origin !== 'null') return sender.origin;
  try { return new URL(sender.url).origin; } catch { return null; }
}

async function handle(msg, sender) {
  const fromExtensionPage = sender.url && sender.url.startsWith(chrome.runtime.getURL(''));
  // Messages from the overlay (content script in a tab).
  if (!fromExtensionPage) {
    const origin = senderOrigin(sender);
    if (!origin || !sender.tab) throw new HubError('Unknown sender.');
    switch (msg.type) {
      case 'drafts:get': return { drafts: await withDrafts(origin) };
      case 'drafts:add': return addDraft(origin, sender, msg);
      case 'drafts:update': return {
        drafts: await withDrafts(origin, (d) => ({
          ...d,
          items: d.items.map((i) => (i.id !== msg.id ? i : {
            ...i,
            kind: KINDS.includes(msg.kind) ? msg.kind : i.kind,
            body: typeof msg.body === 'string' ? clampText(msg.body, 20000) : i.body,
          })),
        })),
      };
      case 'drafts:delete': {
        const drafts = await withDrafts(origin, (d) => ({ ...d, items: d.items.filter((i) => i.id !== msg.id) }));
        await shotDel([msg.id]).catch(() => {});
        return { drafts };
      }
      case 'drafts:note': return { drafts: await withDrafts(origin, (d) => ({ ...d, note: clampText(msg.note, 20000) })) };
      case 'drafts:send': return sendDrafts(origin);
      case 'threads:list': return listThreads(origin, Boolean(msg.all));
      case 'thread:get': return { annotation: await getThread(String(msg.id)) };
      case 'thread:reply': return { message: await replyThread(String(msg.id), msg.body) };
      case 'options:open':
        await chrome.tabs.create({ url: chrome.runtime.getURL(`options.html?origin=${encodeURIComponent(origin)}`) });
        return {};
      default: throw new HubError(`Unknown message ${msg.type}`);
    }
  }
  // Messages from the options page.
  switch (msg.type) {
    case 'options:test': {
      try {
        await hubFetch('GET', '/api/projects', undefined, { hubUrl: msg.hubUrl, token: msg.token });
        return { result: 'ok' };
      } catch (err) {
        if (err.status === 401) return { result: 'unauthorized' };
        if (err.code === 'unreachable') return { result: 'unreachable' };
        if (err.code === 'not_configured') return { result: 'not_configured', message: err.message };
        return { result: 'error', message: err.message };
      }
    }
    case 'projects:get': return hubFetch('GET', '/api/projects');
    case 'projects:put': return hubFetch('PUT', '/api/projects', { origin: msg.origin, project: msg.project });
    default: throw new HubError(`Unknown message ${msg.type}`);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg.type !== 'string') return false;
  handle(msg, sender).then(
    (data) => sendResponse({ ok: true, ...data }),
    (err) => sendResponse({
      ok: false,
      error: err.message || String(err),
      status: err.status || 0,
      settings: ['not_configured', 'unreachable', 'auth'].includes(err.code),
    }),
  );
  return true;
});
