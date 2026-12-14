// End-to-end tests for the Annotate Anything extension against a mock hub.
//
// Host access in tests: the shipped manifest keeps host access optional and relies on
// activeTab, which Chrome grants only when the user clicks the toolbar button or presses
// the shortcut. Headless tests cannot produce that gesture or answer the optional
// permission prompt, so the suite loads a copy of extension/ (in .scratch/ext/) whose
// manifest adds `"host_permissions": ["<all_urls>"]`. Every other file is identical.
// Annotate mode is toggled by calling the same toggleAnnotate(tab) the action and command
// handlers call, from the service worker.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startMockHub } from './mock-hub.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(here, '..', 'extension');
const EXT = path.join(here, '.scratch', 'ext');
const TOKEN = 'test-token-0123456789';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let hub, context, sw, page, cdp, fixtureUrl, origin;
let navigations = [];

async function waitUntil(fn, { timeout = 8000, interval = 50, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

// The overlay lives in a closed shadow root, which page scripts and Playwright selectors
// cannot reach. The DevTools protocol can (DOM.getDocument with pierce).
const overlay = {
  async root() {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (n.localName === 'annotate-anything-overlay') return n.shadowRoots && n.shadowRoots[0] ? n.shadowRoots[0].nodeId : null;
      for (const c of n.children || []) stack.push(c);
    }
    return null;
  },
  async present() { return Boolean(await this.root()); },
  async node(sel) {
    const r = await this.root();
    if (!r) return 0;
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: r, selector: sel });
    return nodeId;
  },
  async count(sel) {
    const r = await this.root();
    if (!r) return 0;
    const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: r, selector: sel });
    return nodeIds.length;
  },
  async eval(sel, fn) {
    const nodeId = await this.node(sel);
    if (!nodeId) throw new Error(`overlay: no node for ${sel}`);
    const { object } = await cdp.send('DOM.resolveNode', { nodeId });
    const { result, exceptionDetails } = await cdp.send('Runtime.callFunctionOn', {
      objectId: object.objectId, functionDeclaration: fn.toString(), returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.text);
    return result.value;
  },
  async visible(sel) {
    if (!(await this.node(sel))) return false;
    return this.eval(sel, function () { return this.getClientRects().length > 0; });
  },
  async text(sel) { return this.eval(sel, function () { return this.textContent; }); },
  async waitVisible(sel, timeout) { return waitUntil(() => this.visible(sel), { timeout, message: `overlay ${sel}` }); },
  async click(sel) {
    await this.waitVisible(sel);
    const nodeId = await this.node(sel);
    const { model } = await cdp.send('DOM.getBoxModel', { nodeId });
    const q = model.border;
    const x = (q[0] + q[2] + q[4] + q[6]) / 4, y = (q[1] + q[3] + q[5] + q[7]) / 4;
    await page.mouse.click(x, y);
  },
};

async function toggle() {
  await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    // eslint-disable-next-line no-undef
    await toggleAnnotate(tab);
  });
}

async function storedDrafts() {
  return sw.evaluate((key) => chrome.storage.local.get(key).then((r) => r[key] || null), `drafts:${origin}`);
}

function pngSize(buf) {
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// Minimal PNG decoder (8-bit RGB/RGBA, non-interlaced), enough for the extension's crops.
function decodePng(buf) {
  assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), 'PNG magic');
  let pos = 8, width = 0, height = 0, depth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString('latin1', pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; colorType = data[9]; interlace = data[12]; }
    else if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  assert.ok(depth === 8 && (colorType === 2 || colorType === 6) && interlace === 0, `unsupported PNG (depth ${depth}, type ${colorType})`);
  const bpp = colorType === 6 ? 4 : 3, stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const x = raw[y * (stride + 1) + 1 + i];
      const a = i >= bpp ? out[y * stride + i - bpp] : 0;
      const b = y ? out[(y - 1) * stride + i] : 0;
      const c = y && i >= bpp ? out[(y - 1) * stride + i - bpp] : 0;
      let v;
      if (f === 0) v = x;
      else if (f === 1) v = x + a;
      else if (f === 2) v = x + b;
      else if (f === 3) v = x + ((a + b) >> 1);
      else {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      out[y * stride + i] = v & 255;
    }
  }
  return { width, height, pixel: (x, y) => Array.from(out.subarray(y * stride + x * bpp, y * stride + x * bpp + 3)) };
}
const parseRgb = (css) => css.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);
const near = (a, b, tol = 3) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

function seedItems(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `d_seed${String(i).padStart(3, '0')}`, created_at: new Date().toISOString(), page_url: fixtureUrl, page_title: 'Fixture page',
    kind: 'fix', body: `note ${i}`, target: { type: 'page' }, has_screenshot: false,
  }));
}
// Replace this origin's stored drafts and make the open overlay re-read them (the overlay reloads on window focus).
async function seedDrafts(n, note = '') {
  await sw.evaluate(([key, value]) => chrome.storage.local.set({ [key]: value }), [`drafts:${origin}`, { note, items: seedItems(n) }]);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await waitUntil(async () => (await overlay.text('.aa-send')).trim() === `Send ${n}`, { message: `Send ${n}` });
}
async function clearDrafts() {
  await sw.evaluate((key) => chrome.storage.local.remove(key), `drafts:${origin}`);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await waitUntil(async () => (await overlay.text('.aa-send')).trim() === 'Send 0', { message: 'Send 0' });
}

before(async () => {
  hub = await startMockHub({ token: TOKEN });
  fixtureUrl = `${hub.url}/fixture.html`;
  origin = hub.url;

  rmSync(EXT, { recursive: true, force: true });
  mkdirSync(path.dirname(EXT), { recursive: true });
  cpSync(SRC, EXT, { recursive: true });
  const manifest = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  manifest.host_permissions = ['<all_urls>']; // test-only, see header comment
  writeFileSync(path.join(EXT, 'manifest.json'), JSON.stringify(manifest, null, 2));

  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    // A real 2x display (not CDP emulation, which captureVisibleTab ignores).
    viewport: null,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--window-size=1280,800', '--force-device-scale-factor=2'],
  });
  sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  await sw.evaluate((s) => chrome.storage.local.set({ settings: s }), { hubUrl: hub.url, token: TOKEN, author: 'me' });

  page = context.pages()[0] || (await context.newPage());
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) navigations.push(f.url()); });
  await page.goto(fixtureUrl);
  cdp = await context.newCDPSession(page);
});

after(async () => {
  if (context) await context.close();
  if (hub) await hub.close();
});

test('(a) in annotate mode a link click opens the popover without navigating, and the button handler does not fire', async () => {
  await toggle();
  await overlay.waitVisible('.aa-panel');
  navigations = [];

  await page.click('a[href="/other.html"]');
  await overlay.waitVisible('.aa-popover');
  await page.waitForTimeout(400);
  assert.equal(page.url(), fixtureUrl, 'page must not navigate');
  assert.deepEqual(navigations, [], 'no main-frame navigation');
  assert.match(await overlay.text('.aa-pop-target'), /<a> Go to the other page/);

  await page.click('#action-btn');
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => window.__clicks), 0, 'button click handler must not fire');
  assert.match(await overlay.text('.aa-pop-target'), /<button> Do the thing/);
  await overlay.click('.aa-cancel');
  assert.equal(await overlay.count('.aa-popover'), 0);
});

test('(b) element annotation is added with a selector that matches exactly one node', async () => {
  await page.click('p.target');
  await overlay.waitVisible('.aa-popover');
  await overlay.click('.aa-chip[data-kind=question]');
  await page.keyboard.type('Why is this paragraph nested twice?');
  await overlay.click('.aa-add');

  const d = await waitUntil(async () => { const s = await storedDrafts(); return s && s.items.length === 1 && s; }, { message: 'first draft' });
  const item = d.items[0];
  assert.equal(item.kind, 'question');
  assert.equal(item.body, 'Why is this paragraph nested twice?');
  assert.equal(item.target.type, 'element');
  assert.equal(item.target.tag, 'p');
  const matches = await page.evaluate((sel) => Array.from(document.querySelectorAll(sel)).map((n) => n.textContent), item.target.selector);
  assert.deepEqual(matches, ['Nested paragraph beta.'], `selector ${item.target.selector} must match exactly the clicked node`);
  await overlay.waitVisible('.aa-pin');
  assert.equal(await overlay.text('.aa-pin'), '1');
});

test('(c) dragging creates an area annotation with a rect', async () => {
  await page.mouse.move(20, 120);
  await page.mouse.down();
  await page.mouse.move(400, 300, { steps: 4 });
  await page.mouse.move(1000, 450, { steps: 4 });
  await page.mouse.up();
  await overlay.waitVisible('.aa-popover');
  assert.match(await overlay.text('.aa-pop-target'), /Area 980 × 330/);
  await overlay.click('.aa-chip[data-kind=discuss]');
  await page.keyboard.type('This whole block feels crowded.');
  await page.keyboard.press('Control+Enter');

  const d = await waitUntil(async () => { const s = await storedDrafts(); return s && s.items.length === 2 && s; }, { message: 'second draft' });
  const area = d.items[1];
  assert.equal(area.kind, 'discuss');
  assert.equal(area.target.type, 'area');
  const scrollY = await page.evaluate(() => window.scrollY);
  assert.deepEqual(area.target.rect, { x: 20, y: 120 + scrollY, width: 980, height: 330 });
  assert.equal(area.target.viewport.dpr, 2);
  assert.equal(await overlay.count('.aa-pin'), 2);
});

test('(d) drafts survive a page reload before sending', async () => {
  await page.reload();
  assert.equal(await overlay.present(), false, 'overlay is gone after reload');
  assert.equal((await storedDrafts()).items.length, 2);
  await toggle();
  await overlay.waitVisible('.aa-panel');
  await waitUntil(async () => (await overlay.count('.aa-draft-item')) === 2, { message: 'two draft items' });
  assert.equal((await overlay.text('.aa-send')).trim(), 'Send 2');
  assert.equal(await overlay.count('.aa-pin'), 2);
});

test('(e)(f) Send posts one batch with both annotations and screenshots, and drafts clear after 201', async () => {
  await overlay.click('.aa-send');
  await waitUntil(() => hub.find('POST', '/api/batches').length >= 1, { message: 'POST /api/batches' });
  await waitUntil(async () => (await storedDrafts()) === null, { message: 'drafts cleared' });
  await page.waitForTimeout(300);

  const posts = hub.find('POST', '/api/batches');
  assert.equal(posts.length, 1, 'exactly one batch POST');
  const req = posts[0];
  assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(req.body.author, 'me');
  const anns = req.body.annotations;
  assert.equal(anns.length, 2);
  assert.deepEqual(anns.map((a) => a.kind), ['question', 'discuss']);
  assert.deepEqual(anns.map((a) => a.body), ['Why is this paragraph nested twice?', 'This whole block feels crowded.']);
  for (const a of anns) {
    assert.equal(a.page_url, fixtureUrl);
    assert.equal(a.page_title, 'Fixture page');
    assert.ok(a.screenshot_png_base64, 'screenshot present');
    const png = Buffer.from(a.screenshot_png_base64, 'base64');
    assert.ok(png.subarray(0, 8).equals(PNG_MAGIC), 'PNG magic bytes');
    const { width, height } = pngSize(png);
    assert.ok(width > 0 && height > 0);
    assert.ok(Math.max(width, height) <= 1600, `long side ${Math.max(width, height)} <= 1600`);
  }
  // The area crop (x 0..1024 CSS px after padding and clamping) is 2048 px wide at dpr 2, so it must have been scaled down.
  assert.equal(Math.max(...Object.values(pngSize(Buffer.from(anns[1].screenshot_png_base64, 'base64')))), 1600);

  // Drafts cleared in the UI as well.
  await waitUntil(async () => (await overlay.count('.aa-draft-item')) === 0, { message: 'empty draft list' });
  assert.equal((await overlay.text('.aa-send')).trim(), 'Send 0');
  assert.equal(await overlay.count('.aa-pin'), 0);
});

test('(f) drafts stay and an error shows when the hub returns 500', async () => {
  await page.click('h1');
  await overlay.waitVisible('.aa-popover');
  await page.keyboard.type('Heading is too loud.');
  await overlay.click('.aa-add');
  await waitUntil(async () => { const s = await storedDrafts(); return s && s.items.length === 1; }, { message: 'draft for 500 case' });

  hub.batchStatus = 500;
  try {
    await overlay.click('.aa-send');
    await overlay.waitVisible('.aa-draft-error');
    assert.match(await overlay.text('.aa-draft-error'), /500/);
    assert.equal(hub.find('POST', '/api/batches').length, 2);
    const d = await storedDrafts();
    assert.equal(d.items.length, 1, 'draft kept after failure');
    assert.equal(d.items[0].body, 'Heading is too loud.');
    assert.equal(await overlay.count('.aa-draft-item'), 1);
  } finally {
    hub.batchStatus = 201;
  }
});

test('(f2) the screenshot shows the annotated page, not the overlay: solid target colour at the crop centre', async () => {
  await clearDrafts();
  const block = await page.locator('#colour-block').boundingBox();
  const cx = block.x + block.width / 2, cy = block.y + block.height / 2;
  // The panel must overlap the block centre, otherwise this test could not catch overlay leakage.
  const panel = await overlay.eval('.aa-panel', function () { const r = this.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; });
  assert.ok(cx > panel.l && cx < panel.r && cy > panel.t && cy < panel.b, `panel ${JSON.stringify(panel)} must cover block centre ${cx},${cy}`);

  await page.mouse.click(block.x + 20, block.y + 20);
  await overlay.waitVisible('.aa-popover');
  await page.keyboard.type('Green block check');
  await overlay.click('.aa-add');
  const d = await waitUntil(async () => { const s = await storedDrafts(); return s && s.items.length === 1 && s; }, { message: 'colour draft' });
  assert.equal(d.items[0].has_screenshot, true);
  const b64 = await sw.evaluate((id) => shotGet(id), d.items[0].id);
  const img = decodePng(Buffer.from(b64, 'base64'));

  const green = [0x00, 0xc8, 0x53];
  const overlayColours = [
    parseRgb(await overlay.eval('.aa-panel', function () { return getComputedStyle(this).backgroundColor; })),
    parseRgb(await overlay.eval('.aa-pin', function () { return getComputedStyle(this).backgroundColor; })),
  ];
  const mx = Math.floor(img.width / 2), my = Math.floor(img.height / 2);
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const px = img.pixel(mx + dx, my + dy);
      assert.ok(near(px, green), `pixel ${mx + dx},${my + dy} is ${px}, expected ${green}`);
      for (const c of overlayColours) assert.ok(!near(px, c, 8), `overlay colour ${c} leaked into the screenshot`);
    }
  }
});

test('(f3) the popover stays open with the typed text and an error when saving fails, then saves on retry', async () => {
  await clearDrafts();
  await sw.evaluate(() => { globalThis.__origAddDraft = addDraft; addDraft = async () => { throw new HubError('boom: storage broke'); }; });
  try {
    await page.click('p.target');
    await overlay.waitVisible('.aa-popover');
    await page.keyboard.type('Precious typed text');
    await overlay.click('.aa-add');
    await overlay.waitVisible('.aa-pop-error');
    assert.match(await overlay.text('.aa-pop-error'), /boom/);
    assert.equal(await overlay.count('.aa-popover'), 1, 'popover still open');
    assert.equal(await overlay.eval('.aa-body-input', function () { return this.value; }), 'Precious typed text');
    assert.equal((await storedDrafts()), null);
  } finally {
    await sw.evaluate(() => { addDraft = globalThis.__origAddDraft; });
  }
  await overlay.click('.aa-add');
  await waitUntil(async () => (await overlay.count('.aa-popover')) === 0, { message: 'popover closed after success' });
  const d = await waitUntil(async () => { const s = await storedDrafts(); return s && s.items.length === 1 && s; }, { message: 'draft saved on retry' });
  assert.equal(d.items[0].body, 'Precious typed text');
});

test('(f4) Esc never discards typed text: it shakes the popover; an empty popover closes', async () => {
  await clearDrafts();
  await page.click('p.target');
  await overlay.waitVisible('.aa-popover');
  await page.keyboard.press('Escape');
  await waitUntil(async () => (await overlay.count('.aa-popover')) === 0, { message: 'empty popover closed by Esc' });
  assert.equal(await overlay.present(), true, 'annotate mode still on');

  await page.click('p.target');
  await overlay.waitVisible('.aa-popover');
  await page.keyboard.type('keep me');
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    assert.equal(await overlay.count('.aa-popover'), 1, `popover open after Esc #${i + 1}`);
    assert.equal(await overlay.eval('.aa-body-input', function () { return this.value; }), 'keep me');
    assert.equal(await overlay.eval('.aa-popover', function () { return this.classList.contains('shake'); }), true, 'shaken');
    assert.equal(await overlay.present(), true);
  }
  await overlay.click('.aa-cancel');
  assert.equal(await overlay.count('.aa-popover'), 0);
});

test('(f5) 120 drafts are sent as three POSTs of 50/50/20, in order, and the drafts end empty', async () => {
  await seedDrafts(120, 'Overall words');
  hub.batchCount = 0;
  const before = hub.find('POST', '/api/batches').length;
  await overlay.click('.aa-send');
  await waitUntil(async () => (await storedDrafts()) === null, { message: 'all drafts sent' });
  const posts = hub.find('POST', '/api/batches').slice(before);
  assert.deepEqual(posts.map((p) => p.body.annotations.length), [50, 50, 20]);
  assert.deepEqual(posts.flatMap((p) => p.body.annotations.map((a) => a.body)), seedItems(120).map((i) => i.body));
  assert.equal(posts[0].body.note, 'Overall words');
  assert.equal(posts[1].body.note, undefined);
  assert.equal(posts[2].body.note, undefined);
  await waitUntil(async () => (await overlay.count('.aa-draft-item')) === 0, { message: 'empty list' });
});

test('(f6) a 500 on the 2nd POST leaves exactly the 70 unsent drafts and reports 50 sent', async () => {
  await seedDrafts(120, 'Overall words');
  hub.batchCount = 0;
  hub.failBatchNumber = 2;
  const before = hub.find('POST', '/api/batches').length;
  try {
    await overlay.click('.aa-send');
    await overlay.waitVisible('.aa-draft-error');
    await waitUntil(async () => /Sent 50 of 120/.test(await overlay.text('.aa-draft-error')), { message: 'sent count shown' });
    assert.match(await overlay.text('.aa-draft-error'), /500/);
  } finally {
    hub.failBatchNumber = 0;
  }
  assert.equal(hub.find('POST', '/api/batches').length - before, 2, 'stopped after the failing POST');
  const d = await storedDrafts();
  assert.deepEqual(d.items.map((i) => i.body), seedItems(120).slice(50).map((i) => i.body));
  assert.equal(d.note, '', 'overall note went with the first chunk');
  assert.equal((await overlay.text('.aa-send')).trim(), 'Send 70');
  assert.equal(await overlay.count('.aa-draft-item'), 70);
  await clearDrafts();
});

test('(f7) while a send is in flight, editing, deleting and the Overall note are disabled, then re-enabled', async () => {
  await seedDrafts(2, 'note');
  hub.batchDelay = 800;
  try {
    await overlay.click('.aa-send');
    await waitUntil(async () => (await overlay.text('.aa-send')).trim() === 'Sending…', { message: 'sending state' });
    assert.equal(await overlay.eval('.aa-edit', function () { return this.disabled; }), true);
    assert.equal(await overlay.eval('.aa-delete', function () { return this.disabled; }), true);
    assert.equal(await overlay.eval('.aa-overall-note', function () { return this.disabled; }), true);
    await waitUntil(async () => (await storedDrafts()) === null, { message: 'send finished' });
  } finally {
    hub.batchDelay = 0;
  }
  assert.equal(await overlay.eval('.aa-overall-note', function () { return this.disabled; }), false);
  await seedDrafts(1);
  assert.equal(await overlay.eval('.aa-edit', function () { return this.disabled; }), false);
  assert.equal(await overlay.eval('.aa-delete', function () { return this.disabled; }), false);
  await clearDrafts();
});

test('(g) Threads shows a seeded agent reply with its author, and a reply posts a human message', async () => {
  const t0 = new Date(Date.now() - 120000).toISOString();
  const t1 = new Date(Date.now() - 60000).toISOString();
  hub.annotations.push({
    id: 'an_seedseed01', batch_id: 'b_seedseed01', created_at: t0, updated_at: t1, project: null,
    page_url: fixtureUrl, page_title: 'Fixture page', origin, kind: 'fix', status: 'open',
    body: 'Button label is unclear.', author: 'me',
    target: { type: 'element', selector: '#action-btn', tag: 'button' }, has_screenshot: false,
  });
  hub.messages.push({ id: 'msg_seedseed01', annotation_id: 'an_seedseed01', author: 'claude-code', role: 'agent', body: 'Renamed it to "Save draft". Does that read better?', created_at: t1 });

  await overlay.click('.aa-tab[data-tab=threads]');
  await overlay.waitVisible('.aa-thread-item[data-id=an_seedseed01]');
  await overlay.waitVisible('.aa-unread-badge');
  assert.equal(await overlay.text('.aa-unread-badge'), '1 new reply');

  await overlay.click('.aa-thread-item[data-id=an_seedseed01]');
  await overlay.waitVisible('.aa-msg.agent');
  assert.equal(await overlay.text('.aa-msg.agent .aa-msg-author'), 'claude-code');
  assert.match(await overlay.text('.aa-msg.agent .aa-msg-body'), /Renamed it to "Save draft"/);
  assert.equal(await overlay.text('.aa-msg.agent .aa-role'), 'Agent');
  assert.equal(await overlay.text('.aa-note'), 'Button label is unclear.');
  // Agent replies are styled differently from the reviewer's messages.
  const agentBg = await overlay.eval('.aa-msg.agent', function () { return getComputedStyle(this).backgroundColor; });
  const noteBg = await overlay.eval('.aa-note', function () { return getComputedStyle(this).backgroundColor; });
  assert.notEqual(agentBg, noteBg);
  await waitUntil(async () => !(await overlay.visible('.aa-unread-badge')), { message: 'unread badge cleared' });

  await overlay.click('.aa-reply-input');
  await page.keyboard.type('Yes, ship it.');
  await overlay.click('.aa-reply-send');
  const posts = await waitUntil(() => { const p = hub.find('POST', '/api/annotations/an_seedseed01/messages'); return p.length && p; }, { message: 'POST messages' });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(posts[0].body, { body: 'Yes, ship it.', author: 'me', role: 'human' });
  await waitUntil(async () => (await overlay.count('.aa-msg.human')) === 1, { message: 'human message rendered' });
  assert.equal(await overlay.text('.aa-msg.human .aa-msg-body'), 'Yes, ship it.');
});

test('(h) Esc exits annotate mode and normal clicks work again', async () => {
  await page.keyboard.press('Escape');
  await waitUntil(async () => !(await overlay.present()), { message: 'overlay removed' });
  await page.click('#action-btn');
  assert.equal(await page.evaluate(() => window.__clicks), 1, 'button handler fires after exit');
  await page.click('a[href="/other.html"]');
  await page.waitForURL(`${hub.url}/other.html`);
});


test('(i) in annotate mode a click over an iframe annotates the iframe element; the inner button does not fire until Esc', async () => {
  await page.goto(fixtureUrl); // (h) ended on the other page
  await toggle();
  await overlay.waitVisible('.aa-panel');
  const box = await page.locator('#frame').boundingBox();
  // Centre of the button inside the frame (20px margin, 200x60).
  await page.mouse.click(box.x + 20 + 100, box.y + 20 + 30);
  await overlay.waitVisible('.aa-popover');
  assert.match(await overlay.text('.aa-pop-target'), /^<iframe>/);
  assert.equal(await page.evaluate(() => window.__frameClicks || 0), 0, 'inner handler must not fire');
  await overlay.click('.aa-cancel');

  await page.keyboard.press('Escape');
  await waitUntil(async () => !(await overlay.present()), { message: 'overlay removed' });
  await page.frameLocator('#frame').locator('#inner').click();
  assert.equal(await page.evaluate(() => window.__frameClicks || 0), 1, 'inner button works after exit');
});

test('(j) a capture is discarded when the sender is no longer the active tab; the draft says so', async () => {
  const args = { origin, fixtureUrl };
  const run = (a) => sw.evaluate(async ({ origin, fixtureUrl }) => {
    const [tab] = await chrome.tabs.query({ url: fixtureUrl });
    const r = await addDraft(origin, { tab }, {
      item: { kind: 'fix', body: 'tab check', page_url: fixtureUrl, page_title: 'Fixture page', target: { type: 'page' } },
      capture: { rect: { x: 100, y: 100, width: 100, height: 100 }, viewport: { width: 1000, height: 600 }, visual: { scale: 1, offsetLeft: 0, offsetTop: 0 } },
    });
    return r.drafts.items[r.drafts.items.length - 1];
  }, a);

  const control = await run(args);
  assert.equal(control.has_screenshot, true, 'control: active tab gets a screenshot');

  const other = await context.newPage();
  await other.goto('about:blank');
  await other.bringToFront();
  let discarded;
  try {
    discarded = await run(args);
  } finally {
    await other.close();
    await page.bringToFront();
  }
  assert.equal(discarded.has_screenshot, false);
  assert.equal(discarded.no_shot, 'tab_changed');
  assert.equal(discarded.body, 'tab check');

  await toggle();
  await overlay.waitVisible('.aa-panel');
  await waitUntil(async () => (await overlay.count('.aa-noshot')) === 1, { message: 'no-screenshot note' });
  assert.match(await overlay.text('.aa-noshot'), /no screenshot .* tab changed/);
  await page.keyboard.press('Escape');
  await sw.evaluate((key) => chrome.storage.local.remove(key), `drafts:${origin}`);
});

test('(g) with no hub URL configured, Send shows the settings hint and makes no request', async () => {
  const saved = await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => r.settings));
  await sw.evaluate((s) => chrome.storage.local.set({ settings: { ...s, hubUrl: '' } }), saved);
  try {
    if (!(await overlay.present())) await toggle();
    await overlay.waitVisible('.aa-panel');
    await seedDrafts(1);
    const before = hub.requests.length;
    await overlay.click('.aa-send');
    await overlay.waitVisible('.aa-draft-error');
    assert.match(await overlay.text('.aa-draft-error'), /Set the hub URL in Options/);
    assert.equal(await overlay.count('.aa-draft-error button'), 1, 'Open settings button');
    assert.equal(hub.requests.length, before, 'no request reached the hub');
    assert.equal((await overlay.text('.aa-send')).trim(), 'Send 1', 'the draft is kept');
  } finally {
    await sw.evaluate((s) => chrome.storage.local.set({ settings: s }), saved);
    await clearDrafts();
  }
});
