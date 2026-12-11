// Options page: hub URL, token, author name, and the origin → project map.
const DEFAULTS = { hubUrl: 'https://omarchy.tail8dc11e.ts.net:4477', token: '', author: 'gar' };
const $ = (id) => document.getElementById(id);

function setStatus(el, text, ok) {
  el.textContent = text;
  el.className = `status ${ok ? 'ok' : 'bad'}`;
}

function normalizeHubUrl(value) {
  const u = new URL(value.trim());
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Use an http(s) URL.');
  return u.origin;
}

function ask(type, data) {
  return chrome.runtime.sendMessage({ type, ...data });
}

async function load() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULTS, ...(settings || {}) };
  $('hubUrl').value = s.hubUrl;
  $('token').value = s.token;
  $('author').value = s.author;
  const origin = new URLSearchParams(location.search).get('origin');
  if (origin) {
    $('origin').value = origin;
    loadProject(origin);
  }
}

async function loadProject(origin) {
  const res = await ask('projects:get', {});
  if (!res || !res.ok) return;
  const hit = (res.projects || []).find((p) => p.origin === origin);
  $('project').value = hit ? hit.project : '';
}

$('reveal').addEventListener('click', () => {
  const t = $('token');
  t.type = t.type === 'password' ? 'text' : 'password';
  $('reveal').textContent = t.type === 'password' ? 'Show' : 'Hide';
});

$('hub-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const status = $('status');
  let hubUrl;
  try {
    hubUrl = normalizeHubUrl($('hubUrl').value);
  } catch (err) {
    setStatus(status, `Hub URL: ${err.message}`, false);
    return;
  }
  // Must run inside the click's user gesture, before any await.
  const granted = chrome.permissions.request({ origins: [`${hubUrl}/*`] }).catch(() => false);
  const settings = {
    hubUrl,
    token: $('token').value.trim(),
    author: $('author').value.trim() || 'gar',
  };
  await chrome.storage.local.set({ settings });
  $('hubUrl').value = hubUrl;
  $('author').value = settings.author;
  setStatus(status, (await granted) ? 'Saved.' : 'Saved. Chrome did not grant access to the hub origin; requests may fail.', await granted);
});

$('test').addEventListener('click', async () => {
  const status = $('status');
  let hubUrl;
  try {
    hubUrl = normalizeHubUrl($('hubUrl').value);
  } catch (err) {
    setStatus(status, `Hub URL: ${err.message}`, false);
    return;
  }
  setStatus(status, 'Testing…', true);
  const res = await ask('options:test', { hubUrl, token: $('token').value.trim() });
  const messages = {
    ok: ['Connected. The hub accepted the token.', true],
    unauthorized: ['401: the hub rejected the token.', false],
    unreachable: ["Unreachable: can't connect to the hub. Is Tailscale up?", false],
  };
  const [text, ok] = messages[res && res.result] || [res && (res.message || res.error) || 'Unexpected error.', false];
  setStatus(status, text, ok);
});

$('project-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const status = $('project-status');
  let origin;
  try {
    origin = new URL($('origin').value.trim()).origin;
  } catch {
    setStatus(status, 'Enter the site origin, e.g. https://example.com', false);
    return;
  }
  const project = $('project').value.trim() || null;
  const res = await ask('projects:put', { origin, project });
  if (res && res.ok) setStatus(status, project ? `Saved: ${origin} → ${project}` : `Removed the project for ${origin}`, true);
  else setStatus(status, (res && res.error) || 'Failed to save.', false);
});

load();
