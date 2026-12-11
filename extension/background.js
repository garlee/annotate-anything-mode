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
// Hub limits are 100 annotations and 30 MB per POST /api/batches; stay well inside them.
const CHUNK_MAX_ANNOTATIONS = 50;
const CHUNK_MAX_BYTES = 20 * 1024 * 1024;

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
  constructor(message, status = 0, code = 'hub', extra = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra; // merged into the error reply (e.g. how many notes were sent)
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

// captureVisibleTab is rate limited (2 calls/s); keep captures spaced out. It captures
// whatever tab is active in the window, so confirm it is still the sender's tab before
// and after the capture; if not, the capture may show another page and is discarded.
let lastCapture = 0;
let captureChain = Promise.resolve();
async function isActiveTab(tab) {
  const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  return Boolean(active) && active.id === tab.id;
}
function captureTab(tab) {
  const run = async () => {
    const wait = lastCapture + 550 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (!(await isActiveTab(tab))) throw new HubError('tab changed', 0, 'tab_changed');
    lastCapture = Date.now();
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    if (!(await isActiveTab(tab))) throw new HubError('tab changed', 0, 'tab_changed');
    return dataUrl;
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

// rect is in layout-viewport CSS pixels; viewport is {width, height} (innerWidth/Height);
// visual is {scale, offsetLeft, offsetTop} of window.visualViewport. The captured image
// covers the visual viewport: layout x maps to image x via (x - offsetLeft) * k, where
// k = imageWidth / (viewport.width / scale). Unzoomed (scale 1, offsets 0) k = imageWidth / viewport.width.
async function captureCrop(tab, rect, viewport, visual) {
  const dataUrl = await captureTab(tab);
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  try {
    const num = (v, d) => (Number.isFinite(v) ? v : d);
    const zoom = num(visual && visual.scale, 1) > 0 ? num(visual && visual.scale, 1) : 1;
    const ox = num(visual && visual.offsetLeft, 0), oy = num(visual && visual.offsetTop, 0);
    const visW = viewport.width / zoom, visH = viewport.height / zoom; // visual viewport in layout CSS px
    const k = bmp.width / visW; // image pixels per layout CSS pixel
    const x0 = Math.max(ox, rect.x - PAD), y0 = Math.max(oy, rect.y - PAD);
    const x1 = Math.min(ox + visW, rect.x + rect.width + PAD);
    const y1 = Math.min(oy + visH, rect.y + rect.height + PAD);
    if (x1 - x0 < 1 || y1 - y0 < 1) return null;
    const sx = Math.round((x0 - ox) * k), sy = Math.round((y0 - oy) * k);
    const sw = Math.min(bmp.width - sx, Math.round((x1 - x0) * k));
    const sh = Math.min(bmp.height - sy, Math.round((y1 - y0) * k));
    if (sw < 1 || sh < 1) return null;
    const m = Math.min(1, MAX_SIDE / Math.max(sw, sh));
    const ow = Math.max(1, Math.round(sw * m)), oh = Math.max(1, Math.round(sh * m));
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
  let noShot = null;
  let hasShot = false;
  if (msg.capture && sender.tab) {
    try {
      const b64 = await captureCrop(sender.tab, msg.capture.rect, msg.capture.viewport, msg.capture.visual);
      if (b64) { await shotPut(id, b64); hasShot = true; }
    } catch (err) {
      if (err.code === 'tab_changed') noShot = 'tab_changed';
      else shotError = `Screenshot failed: ${err.message || err}`;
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
    ...(noShot ? { no_shot: noShot } : {}),
  };
  const drafts = await withDrafts(origin, (d) => ({ ...d, items: [...d.items, draft] }));
  return { drafts, id, shotError };
}

const utf8Bytes = (str) => new TextEncoder().encode(str).length;

// One hub POST takes at most 100 annotations / 30 MB, so send consecutive chunks of at
// most CHUNK_MAX_ANNOTATIONS notes and CHUNK_MAX_BYTES of JSON, in order. Each chunk's
// drafts are removed as soon as the hub accepts it; a failure leaves the rest in place.
async function sendDrafts(origin) {
  const s = await getSettings();
  // Read the current drafts without holding the lock during the network call.
  const drafts = await withDrafts(origin);
  if (!drafts.items.length) throw new HubError('Nothing to send.');
  const entries = [];
  for (const it of drafts.items) {
    const a = { kind: it.kind, body: it.body, page_url: it.page_url, page_title: it.page_title, target: it.target };
    if (it.has_screenshot) {
      const b64 = await shotGet(it.id);
      if (b64) a.screenshot_png_base64 = b64;
    }
    entries.push({ id: it.id, a, bytes: utf8Bytes(JSON.stringify(a)) + 1 });
  }
  const chunks = [];
  let cur = null;
  for (const e of entries) {
    if (!cur || cur.items.length >= CHUNK_MAX_ANNOTATIONS || (cur.bytes + e.bytes > CHUNK_MAX_BYTES && cur.items.length)) {
      cur = { items: [], bytes: 0 };
      chunks.push(cur);
    }
    cur.items.push(e);
    cur.bytes += e.bytes;
  }
  const total = entries.length;
  const note = drafts.note && drafts.note.trim() ? drafts.note.trim() : '';
  const annotationIds = [];
  const batchIds = [];
  let sent = 0;
  for (let i = 0; i < chunks.length; i++) {
    const payload = { author: s.author || 'gar', annotations: chunks[i].items.map((e) => e.a) };
    if (i === 0 && note) payload.note = note;
    let result;
    try {
      result = await hubFetch('POST', '/api/batches', payload);
    } catch (err) {
      if (err instanceof HubError) {
        err.extra = { sent, total, drafts: await withDrafts(origin) };
      }
      throw err;
    }
    const sentIds = new Set(chunks[i].items.map((e) => e.id));
    await withDrafts(origin, (d) => ({
      note: i === 0 && d.note === drafts.note ? '' : d.note,
      items: d.items.filter((it) => !sentIds.has(it.id)),
    }));
    await shotDel([...sentIds]).catch(() => {});
    sent += sentIds.size;
    if (result && result.annotation_ids) annotationIds.push(...result.annotation_ids);
    if (result && result.batch_id) batchIds.push(result.batch_id);
  }
  return { result: { annotation_ids: annotationIds, batch_ids: batchIds }, drafts: await withDrafts(origin) };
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
      ...(err.extra || {}),
    }),
  );
  return true;
});
