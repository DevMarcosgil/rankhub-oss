// test/static.cachebust.test.js — fix-static-cachebust (2026-10-06). Marcos, iPhone Chrome, right after a deploy: he
// picked 2 photos in the job Photos tab's "Add photos", the input said "2 files", and nothing happened: no status, no
// upload request. /static/ was served with max-age=86400 and the pages asked for the same /static/camera.js URL as the
// day before, so his phone ran yesterday's cached camera.js (no Add photos handler) under today's HTML.
// Fix: every /static/ script and stylesheet a page loads carries ?v=<deploy version> (src/assets.js); the Field
// service worker is registered with the same ?v= and caches per deploy.
// The phone test replays the bug: a 390 px headless Chrome first loads a stale camera.js (no Add photos handler,
// max-age=86400) at the unversioned URL, exactly as the phone did before the deploy; then it opens the job's Photos
// tab and picks a photo. It must say "Uploading", upload, and show the photo. Skipped without Chrome.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-cachebust-'));
const { dbAvailable, resetTables } = await import('./helpers.js');
const PORT = 21000 + Math.floor(Math.random() * 20000);
process.env.APP_URL = `http://127.0.0.1:${PORT}`;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { asset, ASSET_VERSION } = await import('../src/assets.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const { launchPhone } = await import('../scripts/lib/cdp-phone.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-cachebust-files-'));
// What the phone had cached: a camera.js from before Add photos existed, cacheable for a day like /static/ was.
const STALE_CAMERA = '/* camera.js from the previous deploy: no Add photos handler */ window.__staleCameraRan = true;';
let serveStale = false;

let app; let phone; let base; let t; let cookie;
before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  app = await buildApp({ logger: false });
  // While serveStale is on, the UNVERSIONED /static/camera.js answers with the stale copy (the old deploy).
  app.addHook('onSend', async (req, reply, payload) => {
    if (!serveStale || req.url !== '/static/camera.js') return payload;
    reply.header('cache-control', 'public, max-age=86400'); reply.removeHeader('etag'); reply.removeHeader('last-modified'); reply.removeHeader('content-length');
    if (payload && typeof payload.destroy === 'function') payload.destroy();
    return STALE_CAMERA;
  });
  await app.listen({ port: PORT, host: '127.0.0.1' });
  base = `http://127.0.0.1:${PORT}`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'cachebust@example.com', password: 'longenough123', workspaceName: 'Cache Bust' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'cachebust.example']);
  const job = await field.createJobTx({ workspaceId, projectId: p.insertId, userId }, { customer_name: 'Pat Moore', address: '5 Elm St' });
  t = { projectId: p.insertId, jobId: job.id ?? job.job?.id, session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }) };
  cookie = `rh_session=${t.session}; rh_project=${t.projectId}`;
  phone = await launchPhone({ width: 390, height: 844, mobile: true, scale: 2 });
  if (phone) await phone.setCookies(base, { rh_session: t.session, rh_project: t.projectId });
});
after(async () => { await phone?.close(); await app?.close(); await closePool(); });

const get = async (url, headers = { cookie }) => { const r = await app.inject({ method: 'GET', url, headers }); assert.equal(r.statusCode, 200, url); return r.body; };
// Every /static/ URL a page loads: <script src>, <link href>, and import-map entries.
function staticUrls(html) {
  const tags = [...html.matchAll(/<(script|link)\b[^>]*>/g)].map((m) => m[0]);
  const urls = [];
  for (const tag of tags) { const m = tag.match(/\s(?:src|href)="(\/static\/[^"]*)"/); if (m) urls.push(m[1]); }
  for (const m of html.matchAll(/<script type="importmap">([\s\S]*?)<\/script>/g)) for (const u of Object.values(JSON.parse(m[1]).imports || {})) if (String(u).startsWith('/static/')) urls.push(u);
  return urls;
}
function assertVersioned(html, page, mustInclude = []) {
  const urls = staticUrls(html);
  assert.ok(urls.length > 0, `${page} loads /static/ assets`);
  const bare = urls.filter((u) => !new RegExp(`[?&]v=${ASSET_VERSION}(&|$)`).test(u));
  assert.deepEqual(bare, [], `${page}: every /static/ script and stylesheet carries ?v=${ASSET_VERSION}`);
  for (const f of mustInclude) assert.ok(urls.some((u) => u.startsWith(f + '?v=')), `${page} loads ${f}?v=`);
}

test('asset(): adds this deploy\'s ?v= to /static/ paths once, leaves anything else alone', () => {
  assert.match(ASSET_VERSION, /^[0-9a-z]+$/);
  assert.equal(asset('/static/camera.js'), `/static/camera.js?v=${ASSET_VERSION}`);
  assert.equal(asset('/static/x.css?a=1'), `/static/x.css?a=1&v=${ASSET_VERSION}`);
  assert.equal(asset(asset('/static/camera.js')), `/static/camera.js?v=${ASSET_VERSION}`);
  assert.equal(asset('https://cdn.example/x.js'), 'https://cdn.example/x.js');
});

test('the app layout, the job Photos tab, the Camera page, the measure page and a public page load every /static/ asset with ?v=', async () => {
  assertVersioned(await get(`/field/job?project=${t.projectId}&job=${t.jobId}&tab=photos`), 'job Photos tab',
    ['/static/app.css', '/static/skin-field.css', '/static/app.js', '/static/mobile.js', '/static/sw-register.js', '/static/camera-core.js', '/static/camera.js', '/static/manifest.webmanifest']);
  assertVersioned(await get(`/field/camera?project=${t.projectId}`), 'Camera page', ['/static/camera-core.js', '/static/camera.js']);
  assertVersioned(await get(`/field/measure?project=${t.projectId}&job=${t.jobId}`), 'measure page (no measure yet: the layout and the image-measure module)');
  assertVersioned(await get(`/seo/site-audit?project=${t.projectId}`), 'SEO app layout', ['/static/skin-seo.css', '/static/app.js']);
  assertVersioned(await get(`/seo/site-audit?format=print&project=${t.projectId}`), 'print layout', ['/static/skin-seo.css']);
  assertVersioned(await get('/login', {}), 'login (public layout)', ['/static/app.css', '/static/signin-clear.js']);
  assertVersioned(await get('/billing'), 'billing', ['/static/billing.css']);
});

// Every view, now and future (#145 added views/crm/lsa.ejs with a bare /static/ script): any "/static/" in an .ejs file
// must be the argument of asset('...'). Quotes of either kind, unquoted attributes, import maps, inline url() and
// string literals in inline scripts all count, so a new view cannot quietly ship a URL the phone caches for a week.
test('no view under views/ hard-codes a /static/ URL (all go through asset())', () => {
  const views = path.resolve(import.meta.dirname, '../views');
  const files = fs.readdirSync(views, { recursive: true }).map(String).filter((f) => f.endsWith('.ejs'));
  assert.ok(files.length > 50, `scanned ${files.length} views`);
  const offenders = [];
  for (const f of files) {
    const s = fs.readFileSync(path.join(views, f), 'utf8');
    // Drop every asset('/static/...') / asset("/static/..." + x) call; whatever /static/ is left is hard-coded.
    const rest = s.replace(/asset\(\s*(['"`])\/static\//g, 'asset($1');
    const restLines = rest.split('\n');
    s.split('\n').forEach((line, i) => { if (restLines[i].includes('/static/')) offenders.push(`${f.split(path.sep).join('/')}:${i + 1}: ${line.trim().slice(0, 120)}`); });
  }
  assert.deepEqual(offenders, [], 'views with a hard-coded /static/ URL (wrap it in asset())');
});

test('cache headers: a versioned URL is immutable for a week; an unversioned one revalidates; sw.js is never cached', async () => {
  const v = await app.inject({ method: 'GET', url: asset('/static/camera.js') });
  assert.equal(v.statusCode, 200); assert.match(v.body, /initPhotoAdd/);
  assert.equal(v.headers['cache-control'], 'public, max-age=604800, immutable');
  const bare = await app.inject({ method: 'GET', url: '/static/camera.js' });
  assert.equal(bare.statusCode, 200); assert.equal(bare.headers['cache-control'], 'no-cache');
  // Another deploy's version (mid-rollout, or an old cached page) is never pinned as immutable with this deploy's bytes.
  for (const url of ['/static/camera.js?v=0ldver1', `/static/camera.js?v=${ASSET_VERSION}x`, '/static/camera.js?v=']) {
    const o = await app.inject({ method: 'GET', url });
    assert.equal(o.statusCode, 200, url); assert.equal(o.headers['cache-control'], 'no-cache', url);
  }
  const sw = await app.inject({ method: 'GET', url: `/static/sw.js?v=${ASSET_VERSION}` });
  assert.equal(sw.headers['cache-control'], 'no-cache'); assert.equal(sw.headers['service-worker-allowed'], '/field/');
});

test('service worker: registered with ?v=, imports and precaches ?v= URLs fetched past the HTTP cache, one cache per deploy, and precaches /field/camera', () => {
  const read = (f) => fs.readFileSync(path.resolve(import.meta.dirname, '../public', f), 'utf8');
  const sw = read('sw.js');
  assert.match(sw, /searchParams\.get\('v'\)/);
  assert.match(sw, /importScripts\(vurl\('\/static\/camera-core\.js'\)\)/);
  assert.match(sw, /importScripts\(vurl\('\/static\/push-sw\.js'\)\)/);
  assert.match(sw, /var CACHE = 'rh-field-shell-v4' \+ \(V \? '-' \+ V : ''\);/);
  assert.match(sw, /var SHELL_URLS = SHELL\.map\(vurl\);/);
  assert.match(sw, /cache: 'reload'/);
  assert.match(sw, /reload\(PAGE_KEY,[\s\S]*?!res\.redirected\) return c\.put\(PAGE_KEY, res\)/, 'install precaches /field/camera, never a sign-in redirect');
  assert.match(sw, /SHELL_URLS\.indexOf\(url\.pathname \+ url\.search\) < 0\) return;/, 'only this deploy\'s versioned shell is served from the cache');
  for (const f of ['sw-register.js', 'push-client.js']) assert.match(read(f), /register\('\/static\/sw\.js' \+ \(/, `${f} registers sw.js with ?v=`);
  assert.match(read('sw-register.js'), /'\/static\/offline-queue\.js' \+ \(RH_ASSET_V/);
});

test('390 px phone with yesterday\'s camera.js in its HTTP cache: Add photos on the job Photos tab says "Uploading", uploads, and the photo shows', async (c) => {
  if (!phone) return c.skip('Chrome not installed');
  // A JPEG made by the browser, saved for the file input.
  await phone.open(`${base}/login`, 100);
  const b64 = await phone.evaluate(`new Promise((res) => { const c = document.createElement('canvas'); c.width = 800; c.height = 600;
    const x = c.getContext('2d'); x.fillStyle = '#36a'; x.fillRect(0, 0, 800, 600);
    c.toBlob((b) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.readAsDataURL(b); }, 'image/jpeg', 0.8); })`);
  const jpg = path.join(tmp, 'IMG_4001.jpg'); fs.writeFileSync(jpg, Buffer.from(b64, 'base64'));
  // Before the deploy: the phone loads /static/camera.js and keeps it for a day.
  serveStale = true;
  try {
    const ran = await phone.evaluate(`new Promise((res) => { const s = document.createElement('script'); s.src = '/static/camera.js'; s.onload = () => res(window.__staleCameraRan === true); s.onerror = () => res(false); document.head.appendChild(s); })`);
    assert.equal(ran, true, 'the stale camera.js is now in the phone\'s HTTP cache');
  } finally { serveStale = false; }
  // After the deploy: the job's Photos tab, pick a photo.
  await phone.open(`${base}/field/job?project=${t.projectId}&job=${t.jobId}&tab=photos`, 500);
  assert.equal(await phone.evaluate('window.__staleCameraRan === true'), false, 'the page did not run the stale cached camera.js');
  const doc = await phone.send('DOM.getDocument', { depth: 1 });
  const node = await phone.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '[data-photo-add] input[type=file]' });
  assert.ok(node.nodeId, 'Add photos is on the job Photos tab');
  await phone.evaluate(`(() => { window.__said = []; const s = document.querySelector('[data-photo-add-status]');
    new MutationObserver(() => window.__said.push(s.textContent)).observe(s, { childList: true, characterData: true, subtree: true }); })()`);
  await phone.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [jpg] });
  const until = async (fn, ms) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(200); } return v; };
  const said = await until(() => phone.evaluate(`(window.__said || []).length ? window.__said : null`), 5000);
  assert.ok(said && said.some((s) => /^Uploading 1 of 1/.test(s)), `the status says Uploading (said: ${JSON.stringify(said)})`);
  const rows = await until(async () => { const r = await q('SELECT id FROM field_photos WHERE project_id=? AND job_id=? AND deleted_at IS NULL', [t.projectId, t.jobId]); return r.length === 1 ? r : null; }, 20000);
  assert.ok(rows, 'the photo is on the job');
  assert.ok(await until(() => phone.evaluate(`document.querySelectorAll('.ph-grid .ph-cell').length === 1`).catch(() => false), 10000), 'the tab reloads and shows the photo');
});
