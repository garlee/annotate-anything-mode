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
  await sw.evaluate((s) => chrome.storage.local.set({ settings: s }), { hubUrl: hub.url, token: TOKEN, author: 'gar' });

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
  assert.equal(req.body.author, 'gar');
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

test('(g) Threads shows a seeded agent reply with its author, and a reply posts a human message', async () => {
  const t0 = new Date(Date.now() - 120000).toISOString();
  const t1 = new Date(Date.now() - 60000).toISOString();
  hub.annotations.push({
    id: 'an_seedseed01', batch_id: 'b_seedseed01', created_at: t0, updated_at: t1, project: null,
    page_url: fixtureUrl, page_title: 'Fixture page', origin, kind: 'fix', status: 'open',
    body: 'Button label is unclear.', author: 'gar',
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
  // Agent replies are styled differently from Gar's messages.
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
  assert.deepEqual(posts[0].body, { body: 'Yes, ship it.', author: 'gar', role: 'human' });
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

