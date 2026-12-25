// test/pm-photos.routes.test.js — Listing photos (2026-11-01) against a fake lux-photo API started in this process (node:http),
// no database and no VPS. Covers the byte routes (src/routes/pm-photos.js) on a bare Fastify with the real multipart plugin,
// and the page handler (src/tools/pm-photos.js) called directly. Checks: the Bearer key goes upstream and never comes back,
// images and zips stream through with our own content type, the upload streams both files through and the caps stop a drop
// before lux gets a complete body, a 409 from deliver comes back as is, disclose is never sent unless changed, and an
// unreachable or unconfigured service reads as plain words. Every address and file name is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Fastify from 'fastify';
import fastifyMultipart from '@fastify/multipart';
import { config } from '../src/config.js';
import pmPhotosRoutes from '../src/routes/pm-photos.js';
import { getTool } from '../src/tools/registry.js';
import '../src/tools/pm-photos.js';
import { decodeNotice } from '../src/realty/lux-photos.js';

const TOKEN = 'fixture-admin-token-0123456789';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('fake-jpeg-bytes')]);
let fake; let base; let seen = []; let next = {};

function reply(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json', 'Content-Length': buf.length, ...headers });
  res.end(buf);
}
before(async () => {
  fake = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('aborted', () => seen.push({ method: req.method, url: req.url, aborted: true }));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return reply(res, 401, { detail: 'admin token required' });
      const key = `${req.method} ${req.url}`;
      if (next[key]) return next[key](req, res, body);
      if (key === 'GET /api/listings') return reply(res, 200, [{ id: 'aaa111bbb222', address: '1 Test Way', look: 'natural', disclose: true, photo_count: 2, created_at: '2026-11-01T12:00:00+00:00' }]);
      if (key === 'GET /api/listings/aaa111bbb222') return reply(res, 200, { id: 'aaa111bbb222', address: '1 Test Way', look: 'natural', disclose: true, photos: [{ id: 'ppp111', filename: 'den.jpg', latest_version_id: 'vvv111', qa_status: 'PASS', approved_version_id: null }] });
      if (key === 'GET /api/listings/aaa111bbb222/queue') return reply(res, 200, { jobs: [{ id: 'j1', photo_id: 'ppp111', filename: 'den.jpg', kind: 'edit', status: 'running', stage: 'tone', progress: 40, error: null, attempts: 1 }], worker: { online: false, last_seen: '2026-11-01T11:59:00+00:00' } });
      if (key === 'PATCH /api/listings/aaa111bbb222') return reply(res, 200, { id: 'aaa111bbb222', ...JSON.parse(body.toString() || '{}') });
      if (key === 'POST /api/listings') return reply(res, 201, { id: 'new000new000', ...JSON.parse(body.toString()) });
      if (key === 'GET /api/photos/ppp111') return reply(res, 200, { id: 'ppp111', listing_id: 'aaa111bbb222', filename: 'den.jpg', width: 10, height: 10, look: 'natural', approved_version_id: null, versions: [{ id: 'vvv111', n: 1, class: 'den', qa_status: 'REVIEW', gate_rc: 0, disclosure_required: true, record: { fails: [], reviews: ['tilt'], warnings: [], stats: {} } }] });
      if (key === 'POST /api/photos/ppp111/approve') return reply(res, 200, { approved_version_id: JSON.parse(body.toString()).version_id });
      if (key === 'GET /api/photos/ppp111/versions/vvv111/web') return reply(res, 200, JPEG, { 'Content-Type': 'text/html' });
      if (key === 'GET /api/photos/ppp111/original') return reply(res, 200, JPEG, { 'Content-Disposition': 'attachment; filename="den.jpg"' });
      if (key === 'GET /api/listings/aaa111bbb222/deliver/mls') return reply(res, 200, Buffer.from('PK-zip-bytes'), { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="1-Test-Way-mls.zip"' });
      if (key === 'GET /api/listings/aaa111bbb222/deliver/web') return reply(res, 409, { detail: { problems: ['den.jpg: altered image needs its disclosed pair (caption + original) before delivery'] } });
      if (key === 'POST /api/listings/aaa111bbb222/photos') {
        const text = body.toString('latin1');
        const names = [...text.matchAll(/filename="([^"]+)"/g)].map((m) => m[1]);
        return reply(res, 201, { created: names.map((n, i) => ({ photo_id: `p${i}`, job_id: `j${i}`, filename: n })) });
      }
      return reply(res, 404, { detail: 'not found' });
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${fake.address().port}`;
});
after(async () => { await new Promise((r) => fake.close(r)); });
beforeEach(() => { seen = []; next = {}; });

const AUTH = { owner: { user: { id: 1, role: 'owner' }, workspace: { id: 1, plan: 'internal' }, kind: 'session' }, member: { user: { id: 2, role: 'member' }, workspace: { id: 1, plan: 'internal' }, kind: 'session' }, customer: { user: { id: 3, role: 'owner' }, workspace: { id: 9, plan: 'pro' }, kind: 'session' } };
async function server({ settings = () => ({ url: base, token: TOKEN }), caps } = {}) {
  const app = Fastify({ logger: false });
  await app.register(fastifyMultipart);
  app.decorateRequest('auth', null);
  app.addHook('preHandler', async (req) => { req.auth = AUTH[req.headers['x-test-as'] || 'owner'] || null; req.apps = new Set(['pm']); });
  await app.register(pmPhotosRoutes, { settings, caps });
  return app;
}
function multipart(files) {
  const b = '----testboundary7';
  const parts = files.map((f) => Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="files"; filename="${f.name}"\r\nContent-Type: image/jpeg\r\n\r\n`), f.data, Buffer.from('\r\n')]));
  return { payload: Buffer.concat([...parts, Buffer.from(`--${b}--\r\n`)]), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
}
const noLeak = (res) => {
  const all = JSON.stringify(res.headers) + res.body;
  assert.ok(!all.includes(TOKEN), 'the key never comes back'); assert.ok(!all.includes('127.0.0.1:'), 'the photo service address never comes back');
};

test('image: streams through with our content type; the Bearer key went upstream only', async () => {
  const app = await server();
  const res = await app.inject({ url: '/pm/listing-photos/file/ppp111/vvv111/web' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/webp', 'fixed per kind, not the upstream text/html');
  assert.deepEqual(res.rawPayload, JPEG);
  assert.equal(seen[0].auth, `Bearer ${TOKEN}`);
  noLeak(res);
  const orig = await app.inject({ url: '/pm/listing-photos/original/ppp111' });
  assert.equal(orig.statusCode, 200); assert.match(orig.headers['content-disposition'], /^attachment; filename="den\.jpg"$/); assert.equal(orig.headers['content-type'], 'image/jpeg');
  const bad = await app.inject({ url: '/pm/listing-photos/file/ppp111/vvv111/secret' });
  assert.equal(bad.statusCode, 404); assert.equal(seen.length, 2, 'an unknown kind never calls the photo service');
  await app.close();
});

test('gate: a member, a customer workspace and an unconfigured service are refused before any call', async () => {
  const app = await server();
  const m = await app.inject({ url: '/pm/listing-photos/queue/aaa111bbb222', headers: { 'x-test-as': 'member' } });
  assert.equal(m.statusCode, 403); assert.match(m.json().message, /owner and admins/);
  const c = await app.inject({ url: '/pm/listing-photos/queue/aaa111bbb222', headers: { 'x-test-as': 'customer' } });
  assert.equal(c.statusCode, 403); assert.match(c.json().message, /owner workspace/);
  assert.equal(seen.length, 0);
  await app.close();
  const off = await server({ settings: () => null });
  const n = await off.inject({ url: '/pm/listing-photos/queue/aaa111bbb222' });
  assert.equal(n.statusCode, 503); assert.equal(n.json().message, 'Photos is not connected yet.');
  await off.close();
});

test('queue: plain words and the offline flag for the poller', async () => {
  const app = await server();
  const res = await app.inject({ url: '/pm/listing-photos/queue/aaa111bbb222' });
  assert.equal(res.statusCode, 200);
  const q = res.json();
  assert.equal(q.online, false); assert.equal(q.active, 1); assert.equal(q.jobs[0].stage, 'Light and colour'); assert.equal(q.jobs[0].statusLabel, 'Working');
  await app.close();
});

test('wrong key and a service that is down: plain words, no key, no address', async () => {
  const wrong = await server({ settings: () => ({ url: base, token: 'not-the-key-xxxxxxxx' }) });
  const r = await wrong.inject({ url: '/pm/listing-photos/queue/aaa111bbb222' });
  assert.equal(r.statusCode, 502); assert.match(r.json().message, /refused RankHub's key/); noLeak(r);
  await wrong.close();
  const down = await server({ settings: () => ({ url: 'http://127.0.0.1:1', token: TOKEN }) });
  const d = await down.inject({ url: '/pm/listing-photos/queue/aaa111bbb222' });
  assert.equal(d.statusCode, 502); assert.equal(d.json().message, 'The photo service did not answer. Try again in a minute.'); noLeak(d);
  await down.close();
});

test('upload: both files stream through as one multipart drop to lux', async () => {
  const app = await server();
  const res = await app.inject({ method: 'POST', url: '/pm/listing-photos/upload/aaa111bbb222', ...multipart([{ name: 'den.jpg', data: JPEG }, { name: 'yard.HEIC', data: Buffer.from('heic-bytes') }]) });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().created, 2); assert.match(res.json().message, /2 photos sent/);
  const up = seen.find((s) => s.url === '/api/listings/aaa111bbb222/photos');
  assert.match(up.type, /^multipart\/form-data; boundary=----RankHubLux[a-f0-9]{24}$/);
  assert.ok(up.body.includes(JPEG) && up.body.includes(Buffer.from('heic-bytes')), 'the bytes arrive unchanged');
  assert.match(up.body.toString('latin1'), /name="files"; filename="den\.jpg"[\s\S]*name="files"; filename="yard\.HEIC"/);
  noLeak(res);
  await app.close();
});

test('upload caps: a wrong type, too many files or too many bytes stop the drop; lux never gets a whole body', async () => {
  const app = await server({ caps: { maxFiles: 2, maxBatchBytes: 40, maxFileBytes: 25 } });
  const type = await app.inject({ method: 'POST', url: '/pm/listing-photos/upload/aaa111bbb222', ...multipart([{ name: 'den.jpg', data: Buffer.from('ok') }, { name: 'notes.pdf', data: Buffer.from('pdf') }]) });
  assert.equal(type.statusCode, 415); assert.match(type.json().message, /notes\.pdf is not a photo/);
  const many = await app.inject({ method: 'POST', url: '/pm/listing-photos/upload/aaa111bbb222', ...multipart([1, 2, 3].map((i) => ({ name: `p${i}.jpg`, data: Buffer.from('x') }))) });
  assert.equal(many.statusCode, 413); assert.match(many.json().message, /at most 2 photos/);
  const big = await app.inject({ method: 'POST', url: '/pm/listing-photos/upload/aaa111bbb222', ...multipart([{ name: 'big.jpg', data: Buffer.alloc(30, 1) }]) });
  assert.equal(big.statusCode, 413); assert.match(big.json().message, /over 0 MB|smaller/);
  const total = await app.inject({ method: 'POST', url: '/pm/listing-photos/upload/aaa111bbb222', ...multipart([{ name: 'a.jpg', data: Buffer.alloc(24, 1) }, { name: 'b.jpg', data: Buffer.alloc(24, 1) }]) });
  assert.equal(total.statusCode, 413); assert.match(total.json().message, /two drops/);
  const none = await app.inject({ method: 'POST', url: '/pm/listing-photos/upload/aaa111bbb222', ...multipart([]) });
  assert.equal(none.statusCode, 400);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!seen.some((s) => s.url.endsWith('/photos') && !s.aborted && s.body?.toString('latin1').includes('--\r\n') && /--\r\n$/.test(s.body.toString('latin1'))), 'no complete multipart body reached lux');
  await app.close();
});

test('deliver: the zip streams through; a 409 comes back as is, as a redirect for the page or JSON', async () => {
  const app = await server();
  const ok = await app.inject({ url: '/pm/listing-photos/deliver/aaa111bbb222/mls?project=4' });
  assert.equal(ok.statusCode, 200); assert.equal(ok.body, 'PK-zip-bytes'); assert.equal(ok.headers['content-type'], 'application/zip');
  assert.equal(ok.headers['content-disposition'], 'attachment; filename="1-Test-Way-mls.zip"');
  const blocked = await app.inject({ url: '/pm/listing-photos/deliver/aaa111bbb222/web?project=4' });
  assert.equal(blocked.statusCode, 303);
  const loc = new URL(blocked.headers.location, 'http://x');
  assert.equal(loc.pathname, '/pm/listing-photos'); assert.equal(loc.searchParams.get('view'), 'deliver'); assert.equal(loc.searchParams.get('project'), '4');
  assert.deepEqual(decodeNotice(loc.searchParams.get('notice')).problems, ['den.jpg: altered image needs its disclosed pair (caption + original) before delivery']);
  const json = await app.inject({ url: '/pm/listing-photos/deliver/aaa111bbb222/web', headers: { accept: 'application/json' } });
  assert.equal(json.statusCode, 409); assert.equal(json.json().problems.length, 1);
  const unknown = await app.inject({ url: '/pm/listing-photos/deliver/aaa111bbb222/print' });
  assert.equal(unknown.statusCode, 404);
  assert.ok(!seen.some((s) => s.method === 'PATCH'), 'delivery never touches the listing');
  await app.close();
});

// ---------- the page handler ----------
const tool = getTool('pm/listing-photos').handler;
const ctx = (as, method = 'GET', query = {}) => ({ req: { auth: AUTH[as], method, query }, workspace: AUTH[as].workspace, project: { id: 4 }, projects: [] });
async function withLux(url, token, fn) {
  const was = { ...config.lux };
  Object.assign(config.lux, { apiUrl: url, adminToken: token });
  try { return await fn(); } finally { Object.assign(config.lux, was); }
}

test('page: not configured is a clear "not connected yet" state; members and customer workspaces are refused', async () => {
  const vm = await withLux('', '', () => tool(ctx('owner')));
  assert.equal(vm.state, 'needs'); assert.match(vm.message, /^Photos is not connected yet\./); assert.equal(vm.statusCode, undefined, 'not an error');
  const m = await withLux(base, TOKEN, () => tool(ctx('member')));
  assert.equal(m.statusCode, 403);
  const c = await withLux(base, TOKEN, () => tool(ctx('customer')));
  assert.equal(c.statusCode, 403);
  assert.equal(seen.length, 0);
});

test('page: list, listing (grid + queue + offline), photo (chips, before/after through RankHub) and deliver with the 409 notice', async () => {
  await withLux(base, TOKEN, async () => {
    const list = await tool(ctx('owner'));
    assert.equal(list.extra.mode, 'list'); assert.equal(list.extra.listings[0].address, '1 Test Way'); assert.equal(list.extra.listings[0].href, '/pm/listing-photos?project=4&listing=aaa111bbb222');
    const l = await tool(ctx('owner', 'GET', { listing: 'aaa111bbb222' }));
    assert.equal(l.extra.mode, 'listing'); assert.equal(l.extra.queue.online, false); assert.equal(l.extra.photos[0].thumb, '/pm/listing-photos/file/ppp111/vvv111/web');
    assert.equal(l.extra.uploadUrl, '/pm/listing-photos/upload/aaa111bbb222');
    const p = await tool(ctx('owner', 'GET', { photo: 'ppp111' }));
    assert.equal(p.extra.mode, 'photo'); assert.equal(p.extra.selected.before, '/pm/listing-photos/file/ppp111/vvv111/before'); assert.equal(p.extra.selected.disclosureRequired, true);
    assert.ok(p.extra.selected.chips.some((c) => c.label === 'Changed: needs disclosure'));
    const blocked = await import('../src/realty/lux-photos.js').then((m) => m.encodeNotice({ problems: ['den.jpg: disclosure gate rc=1'] }));
    const d = await tool(ctx('owner', 'GET', { listing: 'aaa111bbb222', view: 'deliver', set: 'web', notice: blocked }));
    assert.equal(d.extra.mode, 'deliver'); assert.deepEqual(d.extra.notice.problems, ['den.jpg: disclosure gate rc=1']); assert.equal(d.extra.sets[0].href, '/pm/listing-photos/deliver/aaa111bbb222/mls?project=4');
    const json = JSON.stringify([list, l, p, d]);
    assert.ok(!json.includes(TOKEN) && !json.includes(base), 'no key or service address in any view model');
  });
});

test('page writes: create, approve, and edit sends disclose only when the person changed it', async () => {
  await withLux(base, TOKEN, async () => {
    const made = await tool(ctx('owner', 'POST', { action: 'create', address: '2 Test Way', look: 'warm', disclose: ['0', '1'] }));
    assert.equal(made.redirect, '/pm/listing-photos?project=4&listing=new000new000&saved=create');
    assert.deepEqual(JSON.parse(seen.at(-1).body.toString()), { address: '2 Test Way', look: 'warm', disclose: true });
    const same = await tool(ctx('owner', 'POST', { action: 'edit', listing: 'aaa111bbb222', address: '1 Test Way', look: 'airy', disclose: '1', disclose_was: '1' }));
    assert.match(same.redirect, /saved=edit/);
    assert.deepEqual(JSON.parse(seen.at(-1).body.toString()), { address: '1 Test Way', look: 'airy' }, 'disclose left alone');
    await tool(ctx('owner', 'POST', { action: 'edit', listing: 'aaa111bbb222', disclose: '0', disclose_was: '1' }));
    assert.deepEqual(JSON.parse(seen.at(-1).body.toString()), { disclose: false }, 'turned off only because it was chosen');
    const ap = await tool(ctx('owner', 'POST', { action: 'approve', photo: 'ppp111', version: 'vvv111' }));
    assert.equal(ap.redirect, '/pm/listing-photos?project=4&photo=ppp111&v=vvv111&saved=approve');
    assert.deepEqual(JSON.parse(seen.at(-1).body.toString()), { version_id: 'vvv111' });
    const bad = await tool(ctx('owner', 'POST', { action: 'create', look: 'neon' }));
    assert.equal(bad.statusCode, 400); assert.match(bad.message, /Pick a look/);
    const m = await tool(ctx('member', 'POST', { action: 'approve', photo: 'ppp111', version: 'vvv111' }));
    assert.equal(m.statusCode, 403);
  });
});

// ---------- the view renders each mode with real view models, escapes lux text, and never prints the key or address ----------
test('view: list, listing, photo and deliver render; lux text is escaped; offline banner and the 409 problems show', async () => {
  const ejs = (await import('ejs')).default;
  const path = (await import('node:path')).default;
  const { icon } = await import('../src/ui/icons.js');
  const { asset } = await import('../src/assets.js');
  const { fmtLocal } = await import('../src/time.js');
  const { plainPrices } = await import('../src/simple/prices.js');
  const file = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'views', 'tools', 'pm-photos.ejs');
  const render = (vm, query = {}) => ejs.renderFile(file, { vm, tr: (text) => text, auth: AUTH.owner, project: { id: 4, name: 'Realty', domain: 'realty.example' }, projects: [], toolkit: { key: 'pm', title: 'Property Management' }, tool: { slug: 'listing-photos', title: 'Listing photos', blurb: '', inputs: ['project'] }, query, input: {}, fmt: (v) => String(v), fmtLocal, plainPrices, asset, icon, toolPath: (a, b) => `/${a}/${b}`, appUrl: '' });
  next['GET /api/listings'] = (req, res) => reply(res, 200, [{ id: 'aaa111bbb222', address: '<script>alert(1)</script> Way', look: 'warm', disclose: false, photo_count: 0, created_at: '2026-11-01T12:00:00+00:00' }]);
  await withLux(base, TOKEN, async () => {
    const list = await render(await tool(ctx('owner')));
    assert.ok(!list.includes('<script>alert(1)'), 'escaped'); assert.ok(list.includes('&lt;script&gt;alert(1)&lt;/script&gt; Way'));
    assert.match(list, /name="action" value="create"/); assert.match(list, /type="checkbox" name="disclose" value="1" checked/);
    const listing = await render(await tool(ctx('owner', 'GET', { listing: 'aaa111bbb222' })), { listing: 'aaa111bbb222' });
    assert.match(listing, /Photo editor offline/); assert.ok(!/data-lp-offline hidden/.test(listing), 'banner shown when worker.online is false');
    assert.match(listing, /data-upload="\/pm\/listing-photos\/upload\/aaa111bbb222\?project=4"/);
    assert.match(listing, /src="\/pm\/listing-photos\/file\/ppp111\/vvv111\/web"/);
    assert.match(listing, /name="disclose_was" value="1"/);
    const photo = await render(await tool(ctx('owner', 'GET', { photo: 'ppp111' })), { photo: 'ppp111' });
    assert.match(photo, /data-lp-compare/); assert.match(photo, /Approve this version/); assert.match(photo, /held back from delivery/);
    const { encodeNotice } = await import('../src/realty/lux-photos.js');
    const deliver = await render(await tool(ctx('owner', 'GET', { listing: 'aaa111bbb222', view: 'deliver', set: 'web', notice: encodeNotice({ problems: ['den.jpg: <b>gate</b> rc=1'] }) })));
    assert.match(deliver, /Not delivered \(Web set\)/); assert.ok(deliver.includes('den.jpg: &lt;b&gt;gate&lt;/b&gt; rc=1'));
    assert.match(deliver, /href="\/pm\/listing-photos\/deliver\/aaa111bbb222\/mls\?project=4"/);
    const needs = await withLux('', '', async () => render(await tool(ctx('owner'))));
    assert.match(needs, /Photos is not connected yet/); assert.match(needs, /Needs a connection/);
    for (const html of [list, listing, photo, deliver, needs]) { assert.ok(!html.includes(TOKEN)); assert.ok(!html.includes(base)); }
  });
});
