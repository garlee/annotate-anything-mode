// A small stand-in for the Annotate hub: the REST subset the extension uses, bearer
// auth on everything but /health, CORS, request recording, and fixture pages.
// Listens on 127.0.0.1 on a random port.
import http from 'node:http';

const FIXTURE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Fixture page</title>
<style>
  /* Deliberately hostile page CSS: must not leak into the overlay. */
  * { box-sizing: content-box; font-family: Georgia, serif !important; }
  div { color: #8a1c1c; }
  button { font-size: 22px; }
  textarea, button, input { all: unset; }
  body { margin: 0; }
  header { padding: 24px; border-bottom: 1px solid #ddd; }
  .wrap { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; padding: 24px; }
  .card { border: 1px solid #ccc; padding: 16px; min-height: 180px; }
</style>
</head>
<body>
<header><h1>Fixture heading</h1></header>
<main class="wrap">
  <section class="card">
    <div>
      <p>First paragraph in the first card.</p>
      <p>Second paragraph in the first card.</p>
    </div>
    <div>
      <a href="/other.html">Go to the other page</a>
      <button id="action-btn" type="button">Do the thing</button>
    </div>
  </section>
  <section class="card">
    <div><div>
      <p>Nested paragraph alpha.</p>
      <p class="target">Nested paragraph beta.</p>
    </div></div>
  </section>
</main>
<!-- A solid, distinctive colour that must show up in screenshots of it (see the screenshot test). -->
<div id="colour-block" style="position:absolute;left:780px;top:300px;width:440px;height:300px;background:#00c853"></div>
<iframe id="frame" style="position:absolute;left:24px;top:540px;width:320px;height:100px;border:0;background:#eee"
  srcdoc="<button id='inner' style='width:200px;height:60px;margin:20px' onclick='parent.__frameClicks=(parent.__frameClicks||0)+1'>Inner button</button>"></iframe>
<script>
  window.__clicks = 0;
  document.getElementById('action-btn').addEventListener('click', () => { window.__clicks += 1; });
</script>
</body>
</html>`;

const OTHER = `<!doctype html><html><head><title>Other page</title></head><body><h1>Other page</h1></body></html>`;

function rid(prefix) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let s = '';
  for (let i = 0; i < 10; i++) s += alphabet[Math.floor(Math.random() * 32)];
  return `${prefix}_${s}`;
}

export async function startMockHub({ token }) {
  const hub = {
    requests: [],
    annotations: [],
    messages: [],
    projects: [],
    batchStatus: 201,
    batchDelay: 0, // ms to hold each batch response
    failBatchNumber: 0, // fail the Nth batch POST (1-based, counted from batchCount = 0)
    batchCount: 0,
    url: '',
  };

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  };

  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...corsHeaders });
    res.end(JSON.stringify(body));
  }

  function summarize(a) {
    const msgs = hub.messages.filter((m) => m.annotation_id === a.id);
    const agent = msgs.filter((m) => m.role === 'agent');
    return {
      ...a,
      message_count: msgs.length,
      last_message_at: msgs.length ? msgs[msgs.length - 1].created_at : null,
      last_agent_message: agent.length ? agent[agent.length - 1].body.slice(0, 280) : null,
    };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, hub.url);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    hub.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });

    if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders); res.end(); return; }
    if (url.pathname === '/fixture.html' || url.pathname === '/other.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(url.pathname === '/fixture.html' ? FIXTURE : OTHER);
      return;
    }
    if (url.pathname === '/health') { json(res, 200, { ok: true, version: '1' }); return; }
    if (req.headers.authorization !== `Bearer ${token}`) { json(res, 401, { error: 'unauthorized' }); return; }

    const now = new Date().toISOString();
    let m;
    if (req.method === 'POST' && url.pathname === '/api/batches') {
      hub.batchCount += 1;
      if (hub.batchDelay) await new Promise((r) => setTimeout(r, hub.batchDelay));
      if (hub.failBatchNumber && hub.batchCount === hub.failBatchNumber) { json(res, 500, { error: 'mock failure' }); return; }
      if (hub.batchStatus !== 201) { json(res, hub.batchStatus, { error: 'mock failure' }); return; }
      const batchId = rid('b');
      const ids = [];
      for (const a of body.annotations) {
        const id = rid('an');
        ids.push(id);
        hub.annotations.push({
          id, batch_id: batchId, created_at: now, updated_at: now, project: a.project || null,
          page_url: a.page_url, page_title: a.page_title || '', origin: new URL(a.page_url).origin,
          kind: a.kind, status: 'open', body: a.body, author: body.author || 'gar', target: a.target,
          has_screenshot: Boolean(a.screenshot_png_base64),
        });
      }
      json(res, 201, { batch_id: batchId, annotation_ids: ids });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/annotations') {
      const q = url.searchParams;
      const statuses = q.get('status') ? q.get('status').split(',') : null;
      const list = hub.annotations
        .filter((a) => (!q.get('origin') || a.origin === q.get('origin'))
          && (!q.get('page_url') || a.page_url === q.get('page_url'))
          && (!statuses || statuses.includes(a.status)))
        .slice().reverse().map(summarize);
      json(res, 200, { annotations: list });
      return;
    }
    if ((m = url.pathname.match(/^\/api\/annotations\/([^/]+)$/)) && req.method === 'GET') {
      const a = hub.annotations.find((x) => x.id === m[1]);
      if (!a) { json(res, 404, { error: 'not found' }); return; }
      json(res, 200, { ...a, messages: hub.messages.filter((x) => x.annotation_id === a.id) });
      return;
    }
    if ((m = url.pathname.match(/^\/api\/annotations\/([^/]+)\/messages$/)) && req.method === 'POST') {
      const a = hub.annotations.find((x) => x.id === m[1]);
      if (!a) { json(res, 404, { error: 'not found' }); return; }
      const msg = { id: rid('msg'), annotation_id: a.id, author: body.author || 'gar', role: body.role || 'human', body: body.body, created_at: now };
      hub.messages.push(msg);
      json(res, 201, msg);
      return;
    }
    if (url.pathname === '/api/projects' && req.method === 'GET') { json(res, 200, { projects: hub.projects }); return; }
    if (url.pathname === '/api/projects' && req.method === 'PUT') {
      hub.projects = hub.projects.filter((p) => p.origin !== body.origin);
      if (body.project) hub.projects.push({ origin: body.origin, project: body.project });
      json(res, 200, { origin: body.origin, project: body.project });
      return;
    }
    json(res, 404, { error: 'not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  hub.url = `http://127.0.0.1:${server.address().port}`;
  hub.close = () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  hub.find = (method, path) => hub.requests.filter((r) => r.method === method && (path instanceof RegExp ? path.test(r.path) : r.path === path));
  return hub;
}
