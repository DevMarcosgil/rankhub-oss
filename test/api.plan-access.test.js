// Plan access for AI apps (plan-api-access): REST upload, the signed upload link, sheet images, and the MCP image block over HTTP.
// Scope and role refusals, cross-workspace 404, oversize 413, non-PDF refusal, expired and tampered tokens, region crops, not-ready 404.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-plan-access-'));
process.env.FILE_MAX_MB = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { hashPassword, signSession } = await import('../src/auth.js');
const { resetRateLimits, createKey, revokeKey } = await import('../src/api/keys.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const documents = await import('../src/field/documents.js');
const { runPlanRaster } = await import('../src/jobs/plan-raster.js');
const { mintUploadToken, UPLOAD_LINK_TTL_MS, UPLOAD_LINK_RATE } = await import('../src/field/plan-upload-link.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { PDFDocument } = await import('@cantoo/pdf-lib');

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));
let app;
before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(async () => { if (!ok) return; await resetTables(); resetRateLimits(); });

function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name || 'file'}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const pdfFile = (data = TWO, extra = {}) => ({ filename: 'plans.pdf', type: 'application/pdf', data, ...extra });
const bigPdf = () => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(1.2 * 1024 * 1024, 0x20)]);

async function account(email, domain) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain, name: domain, location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once');
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await setWorkspaceApps(user.workspace_id, ['field'], { source: 'owner' });
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  const scope = { workspaceId: user.workspace_id, projectId: project.id, userId: user.id, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Plan access' });
  const H = { authorization: `Bearer ${key}` };
  const call = (method, url, payload) => app.inject({ method, url, headers: H, ...(payload ? { payload } : {}) });
  const upload = (jobId, files, { fields = {}, query = '', headers = H } = {}) => { const m = multipart(fields, files); return app.inject({ method: 'POST', url: `/api/v1/field/jobs/${jobId}/documents${query}`, headers: { ...headers, ...m.headers }, payload: m.payload }); };
  return { H, key, user, project, scope, job, call, upload };
}
// A login in the account's workspace with its own key. permissions = a custom field role.
async function loginKey(a, email, { permissions, scopes = ['read', 'run', 'write'] }) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.scope.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(a.scope, { name: `Role of ${email}`, permissions });
  await team.setUserRole(a.scope, { user_id: u.insertId, role_id: role.id });
  const k = await createKey({ workspaceId: a.scope.workspaceId, userId: u.insertId, name: email, scopes, expiresDays: 30 });
  const H = { authorization: `Bearer ${k.raw}` };
  return { H, userId: u.insertId, keyId: k.id, role };
}
const ALL_PERMS = ['jobs.view', 'jobs.edit', 'documents.view', 'documents.edit'];
const linkFor = async (a, jobId = a.job.id) => { const r = await a.call('POST', `/api/v1/field/jobs/${jobId}/upload-link`, {}); assert.equal(r.statusCode, 200, r.body); return r.json(); };
const pathOf = (url) => new URL(url).pathname;
const postToLink = (url, files, headers = {}) => { const m = multipart({}, files); return app.inject({ method: 'POST', url: pathOf(url), headers: { ...headers, ...m.headers }, payload: m.payload }); };
const docCount = async (a) => Number((await one('SELECT COUNT(*) AS n FROM field_documents WHERE workspace_id=?', [a.scope.workspaceId])).n);
const queuedRaster = async () => (await q("SELECT payload FROM jobs WHERE type='field/plan-raster'")).map((r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload));
const rasterAll = async (measureId) => {
  const rows = await q("SELECT payload FROM jobs WHERE type='field/plan-raster'");
  const payload = typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload;
  assert.equal(payload.measure_id, measureId);
  await runPlanRaster({ id: 1, type: 'field/plan-raster', payload });
  await runPlanRaster({ id: 1, type: 'field/plan-raster', payload });
};

// ---------------- REST upload ----------------
test('REST upload: 201 {document_id, deduped:false}; the same bytes again are 200 deduped:true', skip, async () => {
  const a = await account('pa1@example.com', 'pa1.example');
  const r = await a.upload(a.job.id, [pdfFile()]);
  assert.equal(r.statusCode, 201, r.body);
  assert.ok(r.json().document_id > 0); assert.equal(r.json().deduped, false); assert.equal(r.json().job_id, a.job.id); assert.equal(r.json().measure_id, undefined);
  const again = await a.upload(a.job.id, [pdfFile()]);
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().deduped, true);
  const doc = await one('SELECT * FROM field_documents WHERE id=?', [r.json().document_id]);
  assert.equal(doc.mime, 'application/pdf'); assert.equal(doc.job_id, a.job.id);
});

test('REST upload with open_plan=true opens the takeoff and queues the sheets exactly like plan-open', skip, async () => {
  const a = await account('pa2@example.com', 'pa2.example');
  const r = await a.upload(a.job.id, [pdfFile()], { query: '?open_plan=true' });
  assert.equal(r.statusCode, 201, r.body);
  const out = r.json();
  assert.ok(out.measure_id > 0); assert.equal(out.created, true); assert.equal(out.pages, 2); assert.equal(out.queued, true); assert.ok(out.raster_job);
  const jobs = await queuedRaster();
  assert.equal(jobs.length, 1); assert.equal(jobs[0].measure_id, out.measure_id);
  const st = await a.call('GET', `/api/v1/field/measures/${out.measure_id}`);
  assert.deepEqual(st.json().pages.map((p) => p.status), ['queued', 'queued']);
  // uploading the same bytes again with open_plan returns the same measure (created false) and 200 deduped
  const again = await a.upload(a.job.id, [pdfFile()], { fields: { open_plan: 'true' } });
  assert.equal(again.statusCode, 200, again.body); assert.equal(again.json().deduped, true); assert.equal(again.json().measure_id, out.measure_id); assert.equal(again.json().created, false);
});

test('REST upload refusals: no key 401, read-only key 403, no jobs.edit 403, no file 400, non-PDF 415, bad magic 415, oversize 413', skip, async () => {
  const a = await account('pa3@example.com', 'pa3.example');
  const m = multipart({}, [pdfFile()]);
  const anon = await app.inject({ method: 'POST', url: `/api/v1/field/jobs/${a.job.id}/documents`, headers: m.headers, payload: m.payload });
  assert.equal(anon.statusCode, 401, anon.body);
  const ro = await createKey({ workspaceId: a.scope.workspaceId, userId: a.user.id, name: 'ro', scopes: ['read'], expiresDays: 30 });
  const roRes = await a.upload(a.job.id, [pdfFile()], { headers: { authorization: `Bearer ${ro.raw}` } });
  assert.equal(roRes.statusCode, 403, roRes.body);
  const noEdit = await loginKey(a, 'viewonly-pa3@example.com', { permissions: ['jobs.view', 'documents.view'] });
  const forbidden = await a.upload(a.job.id, [pdfFile()], { headers: noEdit.H });
  assert.equal(forbidden.statusCode, 403, forbidden.body); assert.equal(forbidden.json().error, 'forbidden');
  const noFile = await a.upload(a.job.id, [], { fields: { note: 'x' } });
  assert.equal(noFile.statusCode, 400, noFile.body);
  const txt = await a.upload(a.job.id, [{ filename: 'plans.txt', type: 'text/plain', data: Buffer.from('%PDF-1.4 hello') }]);
  assert.equal(txt.statusCode, 415, txt.body);
  const wrongType = await a.upload(a.job.id, [pdfFile(TWO, { type: 'image/png' })]);
  assert.equal(wrongType.statusCode, 415, wrongType.body);
  const noMagic = await a.upload(a.job.id, [pdfFile(Buffer.from('this is not a pdf at all'))]);
  assert.equal(noMagic.statusCode, 415, noMagic.body);
  const wrongName = await a.upload(a.job.id, [{ filename: 'plans.png', type: 'application/pdf', data: TWO }]);
  assert.equal(wrongName.statusCode, 415, wrongName.body);
  const empty = await a.upload(a.job.id, [pdfFile(Buffer.alloc(0))]);
  assert.ok(empty.statusCode >= 400 && empty.statusCode < 500, empty.body);
  const huge = await a.upload(a.job.id, [pdfFile(bigPdf())]);
  assert.equal(huge.statusCode, 413, huge.body);
  assert.equal(await docCount(a), 0, 'nothing was stored by any refused upload');
});

test('REST upload and upload-link: another workspace job is 404, never 403 and never the row', skip, async () => {
  const a = await account('pa4@example.com', 'pa4.example');
  const b = await account('pa4b@example.com', 'pa4b.example');
  const up = await a.upload(b.job.id, [pdfFile()]);
  assert.equal(up.statusCode, 404, up.body);
  const link = await a.call('POST', `/api/v1/field/jobs/${b.job.id}/upload-link`, {});
  assert.equal(link.statusCode, 404, link.body);
  assert.equal((await a.call('POST', '/api/v1/field/jobs/999999/upload-link', {})).statusCode, 404);
  assert.equal((await a.call('POST', '/api/v1/field/jobs/abc/upload-link', {})).statusCode, 404);
  assert.equal(await docCount(b), 0);
});

// ---------------- upload link ----------------
test('upload-link mint: absolute URL, 30 minutes, job bound; needs write scope and jobs.edit', skip, async () => {
  const a = await account('pl1@example.com', 'pl1.example');
  const l = await linkFor(a);
  assert.match(l.upload_url, /^https?:\/\/.+\/api\/v1\/field\/upload\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
  assert.equal(l.expires_in_seconds, 1800); assert.equal(l.job_id, a.job.id);
  const ms = Date.parse(l.expires_at) - Date.now();
  assert.ok(ms > UPLOAD_LINK_TTL_MS - 60000 && ms <= UPLOAD_LINK_TTL_MS, `expires_at ${ms}`);
  assert.match(l.post, /curl -F "file=@plan\.pdf;type=application\/pdf"/);
  assert.ok(!l.upload_url.includes(a.key) && !JSON.stringify(l).includes(a.key), 'the link carries no API key');
  const ro = await createKey({ workspaceId: a.scope.workspaceId, userId: a.user.id, name: 'ro', scopes: ['read'], expiresDays: 30 });
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/field/jobs/${a.job.id}/upload-link`, headers: { authorization: `Bearer ${ro.raw}` }, payload: {} })).statusCode, 403);
  const noEdit = await loginKey(a, 'viewonly-pl1@example.com', { permissions: ['jobs.view', 'documents.view'] });
  const r = await app.inject({ method: 'POST', url: `/api/v1/field/jobs/${a.job.id}/upload-link`, headers: noEdit.H, payload: {} });
  assert.equal(r.statusCode, 403, r.body);
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/field/jobs/${a.job.id}/upload-link`, payload: {} })).statusCode, 401);
});

test('POST to the link uploads and opens the plan with no key and no CSRF; the answer carries measure_id', skip, async () => {
  const a = await account('pl2@example.com', 'pl2.example');
  const l = await linkFor(a);
  const r = await postToLink(l.upload_url, [pdfFile()]); // no Authorization header at all
  assert.equal(r.statusCode, 201, r.body);
  const out = r.json();
  assert.ok(out.measure_id > 0 && out.document_id > 0); assert.equal(out.pages, 2); assert.equal(out.queued, true); assert.equal(out.job_id, a.job.id);
  assert.equal(r.headers['cache-control'], 'no-store');
  const doc = await one('SELECT * FROM field_documents WHERE id=?', [out.document_id]);
  assert.equal(doc.uploaded_by, a.user.id, 'the upload ran as the user who made the link');
  assert.equal(doc.job_id, a.job.id);
  assert.equal((await queuedRaster()).length, 1);
  // not single use: a second POST inside the window works (same bytes: deduped, same measure)
  const again = await postToLink(l.upload_url, [pdfFile()]);
  assert.equal(again.statusCode, 200, again.body); assert.equal(again.json().measure_id, out.measure_id); assert.equal(again.json().deduped, true);
  // a browser-style POST (Accept text/html) gets a page, not JSON
  const m = multipart({}, [pdfFile()]);
  const html = await app.inject({ method: 'POST', url: pathOf(l.upload_url), headers: { ...m.headers, accept: 'text/html' }, payload: m.payload });
  assert.equal(html.statusCode, 200); assert.match(html.headers['content-type'], /text\/html/); assert.match(html.body, /Plan uploaded/);
});

test('link refusals: tampered 401, expired 410, session token 401, wrong job unreachable; nothing is stored', skip, async () => {
  const a = await account('pl3@example.com', 'pl3.example');
  const l = await linkFor(a);
  const token = pathOf(l.upload_url).split('/').pop();
  const [body, sig] = token.split('.');
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  const forgedJob = `${Buffer.from(JSON.stringify({ ...claims, j: claims.j + 1 })).toString('base64url')}.${sig}`;
  const flipped = `${body}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
  const expired = mintUploadToken({ workspaceId: a.scope.workspaceId, projectId: a.project.id, jobId: a.job.id, userId: a.user.id, sessionVersion: a.user.session_version }, Date.now() - UPLOAD_LINK_TTL_MS - 5000).token;
  const session = signSession({ uid: a.user.id, wid: a.scope.workspaceId, sv: Number(a.user.session_version || 0), exp: Date.now() + 600000 });
  const cases = [[forgedJob, 401], [flipped, 401], [expired, 410], [session, 401]];
  for (const [t, status] of cases) {
    const r = await postToLink(`http://x/api/v1/field/upload/${t}`, [pdfFile()]);
    assert.equal(r.statusCode, status, `${status}: ${r.body}`);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.body.includes(t.slice(0, 40)), false, 'the answer does not echo the token');
    const get = await app.inject({ method: 'GET', url: `/api/v1/field/upload/${t}` });
    assert.equal(get.statusCode, status, `GET ${status}`);
  }
  assert.equal((await postToLink('http://x/api/v1/field/upload/not-a-token', [pdfFile()])).statusCode, 401);
  assert.equal(await docCount(a), 0);
  // the session cookie of a logged-in browser does not help on a bad link (and CSRF is not what stops it)
  assert.equal((await postToLink(`http://x/api/v1/field/upload/${tampered(token)}`, [pdfFile()], { cookie: `rh_session=${session}` })).statusCode, 401);
});
const tampered = (t) => { const [b, s] = t.split('.'); return `${b}.${s.slice(0, -1)}${s.endsWith('A') ? 'B' : 'A'}`; };

test('link: a PDF only (type and magic bytes), oversize 413, empty and missing file refused', skip, async () => {
  const a = await account('pl4@example.com', 'pl4.example');
  const l = await linkFor(a);
  const cases = [
    [[pdfFile(Buffer.from('not a pdf'))], 415], [[{ filename: 'x.png', type: 'image/png', data: Buffer.from('\x89PNG') }], 415], [[pdfFile(TWO, { type: 'text/plain' })], 415],
    [[], 400], [[pdfFile(bigPdf())], 413],
  ];
  for (const [files, status] of cases) { const r = await postToLink(l.upload_url, files); assert.equal(r.statusCode, status, `${status}: ${r.body}`); }
  assert.equal(await docCount(a), 0);
});

test('link: an oversize upload is refused by the gate from its declared length', skip, async () => {
  const a = await account('pl5@example.com', 'pl5.example');
  const l = await linkFor(a);
  // FILE_MAX_MB is 1 in this test; 3 MB is far past the gate's allowance (limit + 256 KB), so the gate answers, not the multipart parser.
  const r = await postToLink(l.upload_url, [pdfFile(Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3 * 1024 * 1024, 0x20)]))]);
  assert.equal(r.statusCode, 413, r.body);
  assert.equal(r.json().error, 'too_large'); assert.match(r.json().message, /larger than 1 MB/);
  assert.equal(await docCount(a), 0);
});

test('link: rate limited per token (429 after the allowance), and another token is unaffected', skip, async () => {
  const a = await account('pl6@example.com', 'pl6.example');
  const l = await linkFor(a);
  for (let i = 0; i < UPLOAD_LINK_RATE.limit; i++) assert.equal((await postToLink(l.upload_url, [pdfFile(Buffer.from('nope'))])).statusCode, 415);
  const over = await postToLink(l.upload_url, [pdfFile()]);
  assert.equal(over.statusCode, 429, over.body); assert.ok(over.headers['retry-after']);
  assert.equal(await docCount(a), 0);
  const other = await linkFor(a);
  assert.equal(other.upload_url === l.upload_url, false);
  assert.equal((await postToLink(other.upload_url, [pdfFile()])).statusCode, 201);
});

test('link: runs under the issuing user; losing jobs.edit, deactivation, a new session version or a revoked key kill it', skip, async () => {
  const a = await account('pl7@example.com', 'pl7.example');
  const w = await loginKey(a, 'worker-pl7@example.com', { permissions: ALL_PERMS });
  const mint = async () => { const r = await app.inject({ method: 'POST', url: `/api/v1/field/jobs/${a.job.id}/upload-link`, headers: w.H, payload: {} }); assert.equal(r.statusCode, 200, r.body); return r.json().upload_url; };
  const url1 = await mint();
  const first = await postToLink(url1, [pdfFile()]);
  assert.equal(first.statusCode, 201, first.body);
  const doc = await one('SELECT uploaded_by FROM field_documents WHERE id=?', [first.json().document_id]);
  assert.equal(doc.uploaded_by, w.userId, 'uploaded as the worker, not the owner');
  // the token authorises that job only: it cannot be pointed at another job (the job is inside the signature)
  // role loses jobs.edit
  const view = await team.createRole(a.scope, { name: 'View only', permissions: ['jobs.view', 'documents.view'] });
  await team.setUserRole(a.scope, { user_id: w.userId, role_id: view.id });
  const lost = await postToLink(url1, [pdfFile(Buffer.concat([TWO, Buffer.from('\n%x')]))]);
  assert.equal(lost.statusCode, 403, lost.body);
  assert.equal((await app.inject({ method: 'GET', url: pathOf(url1) })).statusCode, 403);
  await team.setUserRole(a.scope, { user_id: w.userId, role_id: w.role.id });
  assert.equal((await postToLink(url1, [pdfFile()])).statusCode, 200, 'back with the role, the same link works again');
  // revoked key
  await revokeKey(a.scope.workspaceId, w.keyId);
  assert.equal((await postToLink(url1, [pdfFile()])).statusCode, 401);
  // new link, then the user is deactivated
  const k2 = await createKey({ workspaceId: a.scope.workspaceId, userId: w.userId, name: 'k2', scopes: ['read', 'write'], expiresDays: 30 });
  const r2 = await app.inject({ method: 'POST', url: `/api/v1/field/jobs/${a.job.id}/upload-link`, headers: { authorization: `Bearer ${k2.raw}` }, payload: {} });
  const url2 = r2.json().upload_url;
  await q('UPDATE users SET session_version = session_version + 1 WHERE id=?', [w.userId]);
  assert.equal((await postToLink(url2, [pdfFile()])).statusCode, 401, 'a new session version ends the link');
  await q('UPDATE users SET session_version = session_version - 1 WHERE id=?', [w.userId]);
  assert.equal((await postToLink(url2, [pdfFile()])).statusCode, 200);
  await q('UPDATE users SET deactivated_at = NOW() WHERE id=?', [w.userId]);
  assert.equal((await postToLink(url2, [pdfFile()])).statusCode, 401);
});

test('link GET page: one file form, escaped, no key, no-store, never indexed', skip, async () => {
  const a = await account('pl8@example.com', 'pl8.example');
  await q('UPDATE field_jobs SET job_code=? WHERE id=?', ['<script>alert(1)</script>"x', a.job.id]);
  const l = await linkFor(a);
  const g = await app.inject({ method: 'GET', url: pathOf(l.upload_url) });
  assert.equal(g.statusCode, 200, g.body);
  assert.match(g.headers['content-type'], /text\/html/);
  assert.match(g.headers['cache-control'], /no-store/);
  assert.equal(g.headers['referrer-policy'], 'no-referrer');
  assert.match(g.headers['content-security-policy'], /default-src 'none'/);
  assert.match(g.headers['x-robots-tag'], /noindex/);
  assert.equal((g.body.match(/<input type="file"/g) || []).length, 1);
  assert.match(g.body, /enctype="multipart\/form-data"/); assert.match(g.body, /accept="application\/pdf,\.pdf"/);
  assert.equal(g.body.includes('<script'), false, 'job code is escaped');
  assert.match(g.body, /&lt;script&gt;/);
  const noToken = g.body.split(pathOf(l.upload_url).split('/').pop()).join('');
  assert.equal(g.body.includes(a.key), false); assert.equal(/rh_[A-Za-z0-9_-]{20,}/.test(noToken), false, 'no API key on the page');
  assert.equal(g.body.includes('Authorization'), false);
});

test('the request log redacts the token (logger on)', skip, async () => {
  const lines = [];
  const logged = await buildApp({ logger: { level: 'info', stream: { write: (s) => lines.push(s) } } });
  try {
    const token = mintUploadToken({ workspaceId: 1, projectId: 1, jobId: 1, userId: 1 }).token;
    await logged.inject({ method: 'GET', url: `/api/v1/field/upload/${token}` });
    await logged.inject({ method: 'POST', url: `/api/v1/field/upload/${token}x`, headers: { 'content-type': 'multipart/form-data; boundary=x' }, payload: '--x--' });
    const all = lines.join('');
    assert.ok(all.length > 0);
    assert.equal(all.includes(token.slice(0, 30)), false, 'no log line carries the token');
  } finally { await logged.close(); }
});

// ---------------- sheet images ----------------
async function readyPlan(a) {
  const up = await a.upload(a.job.id, [pdfFile()], { query: '?open_plan=true' });
  assert.equal(up.statusCode, 201, up.body);
  return up.json();
}
const metaOf = (res) => JSON.parse(decodeURIComponent(res.headers['x-plan-sheet']));
const jpegSize = async (buf) => { const { loadImage } = await import('@napi-rs/canvas'); const i = await loadImage(buf); return [i.width, i.height]; };

test('sheet image: 404 not_ready until the page is rasterised, then a JPEG within 1568 px with metadata', skip, async () => {
  const a = await account('si1@example.com', 'si1.example');
  const plan = await readyPlan(a);
  const pages = await q('SELECT id FROM field_plan_pages WHERE measure_id=? ORDER BY page_no', [plan.measure_id]);
  const early = await a.call('GET', `/api/v1/field/plan/pages/${pages[0].id}/image`);
  assert.equal(early.statusCode, 404, early.body); assert.equal(early.json().error, 'not_ready'); assert.match(early.json().message, /field_plan/);
  await rasterAll(plan.measure_id);
  const r = await a.call('GET', `/api/v1/field/plan/pages/${pages[0].id}/image`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-type'], 'image/jpeg'); assert.match(r.headers['cache-control'], /no-store/);
  const [w, h] = await jpegSize(r.rawPayload);
  assert.ok(Math.max(w, h) <= 1568 && Math.max(w, h) >= 400, `${w}x${h}`);
  const m = metaOf(r);
  assert.equal(m.page_no, 1); assert.equal(m.page_count, 2); assert.equal(m.page_id, pages[0].id); assert.deepEqual(m.image_px, [w, h]);
  assert.equal(m.scale, null); assert.equal(m.max_edge, 1568);
  assert.equal((await a.call('GET', `/api/v1/field/plan/pages/${pages[1].id}/image`)).statusCode, 200);
});

test('sheet image: region crop dimensions follow the region in PDF points; max_edge resizes; a region is clamped', skip, async () => {
  const a = await account('si2@example.com', 'si2.example');
  const plan = await readyPlan(a); await rasterAll(plan.measure_id);
  const page = await one('SELECT id, raster_px_per_pt FROM field_plan_pages WHERE measure_id=? ORDER BY page_no LIMIT 1', [plan.measure_id]);
  const s = Number(page.raster_px_per_pt);
  const whole = await a.call('GET', `/api/v1/field/plan/pages/${page.id}/image?max_edge=4000`);
  const [W, H] = metaOf(whole).sheet_size_pt;
  // a quarter of the sheet (lower-left quadrant in pt, y up), at full stored resolution
  const q4 = await a.call('GET', `/api/v1/field/plan/pages/${page.id}/image?max_edge=4000&region=0,0,${W / 2},${H / 2}`);
  assert.equal(q4.statusCode, 200, q4.body);
  const [cw, ch] = await jpegSize(q4.rawPayload);
  const expect = [(W / 2) * s, (H / 2) * s]; // region and sheet_size_pt are in the displayed sheet, so rotation does not swap them
  assert.ok(Math.abs(cw - expect[0]) <= 2 && Math.abs(ch - expect[1]) <= 2, `crop ${cw}x${ch} expected about ${expect.map((n) => Math.round(n))}`);
  assert.deepEqual(metaOf(q4).region_pt, [0, 0, W / 2, H / 2].map((n) => Math.round(n * 1000) / 1000));
  // max_edge shrinks the crop, keeping the aspect
  const small = await a.call('GET', `/api/v1/field/plan/pages/${page.id}/image?max_edge=200&region=0,0,${W / 2},${H / 2}`);
  const [sw, sh] = await jpegSize(small.rawPayload);
  assert.equal(Math.max(sw, sh), 200); assert.ok(Math.abs(sw / sh - cw / ch) < 0.02);
  // a region that sticks out is clamped to the sheet: the same picture as the whole sheet
  const out = await a.call('GET', `/api/v1/field/plan/pages/${page.id}/image?max_edge=4000&region=-100,-100,${W * 3},${H * 3}`);
  assert.equal(out.statusCode, 200); assert.deepEqual(await jpegSize(out.rawPayload), await jpegSize(whole.rawPayload));
  assert.deepEqual(metaOf(out).region_pt, [0, 0, W, H].map((n) => Math.round(n * 1000) / 1000));
});

test('sheet image: malformed or empty region and bad max_edge are 400', skip, async () => {
  const a = await account('si3@example.com', 'si3.example');
  const plan = await readyPlan(a); await rasterAll(plan.measure_id);
  const page = await one('SELECT id FROM field_plan_pages WHERE measure_id=? ORDER BY page_no LIMIT 1', [plan.measure_id]);
  const get = (qs) => a.call('GET', `/api/v1/field/plan/pages/${page.id}/image?${qs}`);
  for (const bad of ['region=1,2,3', 'region=a,b,c,d', 'region=5,5,5,9', 'region=9,9,1,1', 'region=1,2,3,4,5', 'region=,,,', 'region=1e999,0,5,5']) { const r = await get(bad); assert.equal(r.statusCode, 400, `${bad}: ${r.body}`); assert.equal(r.json().error, 'bad_region'); }
  for (const outside of ['region=100000,100000,200000,200000', 'region=-50,-50,-1,-1']) { const r = await get(outside); assert.equal(r.statusCode, 400, `${outside}: ${r.body}`); assert.equal(r.json().error, 'empty_region'); }
  for (const bad of ['max_edge=10', 'max_edge=4001', 'max_edge=abc', 'max_edge=1.5']) { const r = await get(bad); assert.equal(r.statusCode, 400, `${bad}: ${r.body}`); assert.equal(r.json().error, 'bad_max_edge'); }
  assert.equal((await get('max_edge=64')).statusCode, 200);
  assert.equal((await get('')).statusCode, 200);
});

test('sheet image: another workspace 404, no jobs.view 403, no key 401, unknown id 404', skip, async () => {
  const a = await account('si4@example.com', 'si4.example');
  const b = await account('si4b@example.com', 'si4b.example');
  const plan = await readyPlan(a); await rasterAll(plan.measure_id);
  const page = await one('SELECT id FROM field_plan_pages WHERE measure_id=? ORDER BY page_no LIMIT 1', [plan.measure_id]);
  const url = `/api/v1/field/plan/pages/${page.id}/image`;
  assert.equal((await b.call('GET', url)).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
  assert.equal((await a.call('GET', '/api/v1/field/plan/pages/999999/image')).statusCode, 404);
  assert.equal((await a.call('GET', '/api/v1/field/plan/pages/abc/image')).statusCode, 404);
  const noView = await loginKey(a, 'noview-si4@example.com', { permissions: ['documents.view'] });
  const r = await app.inject({ method: 'GET', url, headers: noView.H });
  assert.equal(r.statusCode, 403, r.body); assert.equal(r.json().error, 'forbidden');
  const ok2 = await loginKey(a, 'view-si4@example.com', { permissions: ['jobs.view', 'documents.view'], scopes: ['read'] });
  assert.equal((await app.inject({ method: 'GET', url, headers: ok2.H })).statusCode, 200);
});

test('sheet image: an owner-only plan document is a 404 for a role that cannot read it', skip, async () => {
  const a = await account('si5@example.com', 'si5.example');
  const plan = await readyPlan(a); await rasterAll(plan.measure_id);
  const page = await one('SELECT id, document_id FROM field_plan_pages WHERE measure_id=? ORDER BY page_no LIMIT 1', [plan.measure_id]);
  await q("UPDATE field_documents SET access='owner' WHERE id=?", [page.document_id]);
  const viewer = await loginKey(a, 'view-si5@example.com', { permissions: ['jobs.view', 'documents.view'] });
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/field/plan/pages/${page.id}/image`, headers: viewer.H })).statusCode, 404);
  assert.equal((await a.call('GET', `/api/v1/field/plan/pages/${page.id}/image`)).statusCode, 200);
});

// ---------------- MCP over HTTP ----------------
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
const mcp = async (H, method, params = {}, id = 1) => {
  const res = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id, method, params } });
  return { status: res.statusCode, body: res.body ? res.json() : null };
};

test('MCP over HTTP: field_plan_sheet returns an image block and a text block; field_plan_upload_link returns a link', skip, async () => {
  const a = await account('mc1@example.com', 'mc1.example');
  const plan = await readyPlan(a);
  const pages = await q('SELECT id FROM field_plan_pages WHERE measure_id=? ORDER BY page_no', [plan.measure_id]);
  const early = await mcp(a.H, 'tools/call', { name: 'field_plan_sheet', arguments: { page_id: pages[0].id } });
  assert.equal(early.body.result.isError, true); assert.match(early.body.result.content[0].text, /not_ready/);
  await rasterAll(plan.measure_id);
  const r = await mcp(a.H, 'tools/call', { name: 'field_plan_sheet', arguments: { page_id: pages[0].id, region: [0, 0, 100, 100], max_edge: 600 } });
  assert.equal(r.status, 200);
  const res = r.body.result;
  assert.equal(res.isError, false);
  assert.equal(res.content[0].type, 'image'); assert.equal(res.content[0].mimeType, 'image/jpeg');
  const bytes = Buffer.from(res.content[0].data, 'base64');
  assert.equal(bytes.subarray(0, 2).toString('hex'), 'ffd8');
  const info = JSON.parse(res.content[1].text);
  assert.equal(info.page_no, 1); assert.equal(info.page_count, 2); assert.deepEqual(info.region_pt, [0, 0, 100, 100]);
  const [w, h] = await jpegSize(bytes); assert.deepEqual(info.image_px, [w, h]); assert.ok(Math.max(w, h) <= 600);
  const bad = await mcp(a.H, 'tools/call', { name: 'field_plan_sheet', arguments: { page_id: pages[0].id, region: [5, 5, 5, 9] } });
  assert.equal(bad.body.result.isError, true); assert.match(bad.body.result.content[0].text, /bad_region/);
  const refused = await mcp(a.H, 'tools/call', { name: 'field_plan_upload_link', arguments: { job_id: a.job.id } });
  assert.equal(refused.body.result.isError, true); assert.match(refused.body.result.content[0].text, /confirm_required/);
  const link = await mcp(a.H, 'tools/call', { name: 'field_plan_upload_link', arguments: { job_id: a.job.id, confirm: true } });
  assert.equal(link.body.result.isError, false);
  const out = JSON.parse(link.body.result.content[0].text);
  assert.match(out.upload_url, /\/api\/v1\/field\/upload\//); assert.equal(out.job_id, a.job.id);
  // the link the tool made works, as the key's user
  const up = await postToLink(out.upload_url, [pdfFile()]);
  assert.ok([200, 201].includes(up.statusCode), up.body);
  assert.equal(up.json().measure_id, plan.measure_id);
});

test('MCP over HTTP: a 5xx from the sheet route never repeats internals', skip, async () => {
  const a = await account('mc2@example.com', 'mc2.example');
  const plan = await readyPlan(a); await rasterAll(plan.measure_id);
  const page = await one('SELECT id, raster_key FROM field_plan_pages WHERE measure_id=? ORDER BY page_no LIMIT 1', [plan.measure_id]);
  // corrupt the stored raster so decoding throws
  const files = await import('../src/field/files.js');
  fs.writeFileSync(files.localPath(page.raster_key), Buffer.from('not a jpeg at all'));
  const r = await a.call('GET', `/api/v1/field/plan/pages/${page.id}/image`);
  assert.equal(r.statusCode, 500, r.body);
  assert.equal(r.json().error, 'internal_error');
  assert.equal(/ENOENT|Error:|at \/|\.js|stack|jpeg/i.test(r.body), false, `leaked: ${r.body}`);
});

// ---------------- fix round 1 ----------------
const pdfWithPages = async (n) => { const d = await PDFDocument.create(); for (let i = 0; i < n; i++) d.addPage([200, 100]); return Buffer.from(await d.save()); };
const accept = { accept: 'text/html' };

test('fix1: a link POST with no content-length (chunked) is 411 before the body is read; extra files and fields are refused', skip, async () => {
  const a = await account('fx1@example.com', 'fx1.example');
  const l = await linkFor(a);
  const m = multipart({}, [pdfFile()]);
  const chunked = await app.inject({ method: 'POST', url: pathOf(l.upload_url), headers: { ...m.headers, 'transfer-encoding': 'chunked' }, payload: Readable.from([m.payload]) });
  assert.equal(chunked.statusCode, 411, chunked.body); assert.equal(chunked.json().error, 'length_required');
  assert.equal(await docCount(a), 0);
  // a second file part (any field name) is over the link's limit of one file
  const two = await postToLink(l.upload_url, [pdfFile(), { ...pdfFile(), name: 'other' }]);
  assert.equal(two.statusCode, 413, two.body);
  // more than a handful of plain fields is over the limit too
  const fields = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}`, 'x']));
  const many = multipart(fields, [pdfFile()]);
  const manyRes = await app.inject({ method: 'POST', url: pathOf(l.upload_url), headers: many.headers, payload: many.payload });
  assert.equal(manyRes.statusCode, 413, manyRes.body);
  assert.equal(await docCount(a), 0);
  // one file plus the browser form's hidden _csrf field still works
  const ok1 = multipart({ _csrf: 'x' }, [pdfFile()]);
  assert.equal((await app.inject({ method: 'POST', url: pathOf(l.upload_url), headers: ok1.headers, payload: ok1.payload })).statusCode, 201);
});

test('fix2: a link made with an OAuth token dies when the token is revoked; an unknown key id shape fails closed', skip, async () => {
  const a = await account('fx2@example.com', 'fx2.example');
  const oa = await q('INSERT INTO oauth_apps (workspace_id, created_by, name, client_id, client_secret_hash, redirect_uris, scopes, visibility, status) VALUES (?,?,?,?,?,?,?,?,?)', [a.scope.workspaceId, a.user.id, 'T', `rhapp_${crypto.randomBytes(9).toString('hex')}`, 'x'.repeat(64), '[]', 'read,write', 'private', 'active']);
  await q('INSERT INTO oauth_installs (app_id, workspace_id, installed_by, scopes) VALUES (?,?,?,?)', [oa.insertId, a.scope.workspaceId, a.user.id, 'read,write']);
  const tok = await q('INSERT INTO oauth_tokens (app_id, workspace_id, user_id, scopes, access_hash, access_expires_at) VALUES (?,?,?,?,?, DATE_ADD(NOW(), INTERVAL 1 HOUR))', [oa.insertId, a.scope.workspaceId, a.user.id, 'read,write', crypto.randomBytes(32).toString('hex')]);
  const base = { workspaceId: a.scope.workspaceId, projectId: a.project.id, jobId: a.job.id, userId: a.user.id, sessionVersion: a.user.session_version };
  const url = (keyId, over = {}) => `http://x/api/v1/field/upload/${mintUploadToken({ ...base, ...over, keyId }).token}`;
  assert.equal((await postToLink(url(`o${tok.insertId}`), [pdfFile()])).statusCode, 201);
  assert.equal((await postToLink(url('abc'), [pdfFile()])).statusCode, 401, 'unknown shape');
  assert.equal((await postToLink(url('o999999'), [pdfFile()])).statusCode, 401, 'no such token');
  const other = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.scope.workspaceId, 'other-fx2@example.com', hashPassword('longenough123'), 'o', 'member']);
  assert.equal((await postToLink(url(`o${tok.insertId}`, { userId: other.insertId, sessionVersion: 0 }), [pdfFile()])).statusCode, 401, 'token belongs to another user');
  await q('UPDATE oauth_tokens SET revoked_at = NOW() WHERE id=?', [tok.insertId]);
  assert.equal((await postToLink(url(`o${tok.insertId}`), [pdfFile()])).statusCode, 401, 'revoked token');
  assert.equal((await app.inject({ method: 'GET', url: pathOf(url(`o${tok.insertId}`)) })).statusCode, 401);
});

test('fix3: a PDF that cannot open as a plan is not stored (REST open_plan and link): unreadable, and over 200 pages', skip, async () => {
  const a = await account('fx3@example.com', 'fx3.example');
  const l = await linkFor(a);
  const junk = Buffer.from('%PDF-1.4\nthis is not a real pdf body\n');
  const big = await pdfWithPages(201);
  const r1 = await a.upload(a.job.id, [pdfFile(junk)], { query: '?open_plan=true' });
  assert.equal(r1.statusCode, 400, r1.body);
  const r2 = await a.upload(a.job.id, [pdfFile(big)], { query: '?open_plan=true' });
  assert.equal(r2.statusCode, 413, r2.body);
  assert.equal((await postToLink(l.upload_url, [pdfFile(junk)])).statusCode, 400);
  assert.equal((await postToLink(l.upload_url, [pdfFile(big)])).statusCode, 413);
  assert.equal(await docCount(a), 0, 'no document row');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='field_document_mirror'")).n), 0, 'no Drive mirror job');
  // without open_plan the file is just stored, as before
  assert.equal((await a.upload(a.job.id, [pdfFile(junk)])).statusCode, 201);
});

test('fix4: a link stops working when the Field app is off for the workspace (GET and POST)', skip, async () => {
  const a = await account('fx4@example.com', 'fx4.example');
  const l = await linkFor(a);
  assert.equal((await postToLink(l.upload_url, [pdfFile()])).statusCode, 201);
  await setWorkspaceApps(a.scope.workspaceId, ['field'], { status: 'canceled', source: 'owner' });
  const post = await postToLink(l.upload_url, [pdfFile()]);
  assert.equal(post.statusCode, 403, post.body); assert.equal(post.json().error, 'app_not_enabled');
  assert.equal((await app.inject({ method: 'GET', url: pathOf(l.upload_url) })).statusCode, 403);
});

test('fix6: a failed sheet has its own code; an owner-only sheet that is not ready is a plain 404 for a role that cannot read it', skip, async () => {
  const a = await account('fx6@example.com', 'fx6.example');
  const plan = await readyPlan(a);
  const pages = await q('SELECT id, document_id FROM field_plan_pages WHERE measure_id=? ORDER BY page_no', [plan.measure_id]);
  const url = (id) => `/api/v1/field/plan/pages/${id}/image`;
  await q("UPDATE field_plan_pages SET status='failed', error='boom internal detail' WHERE id=?", [pages[0].id]);
  const failed = await a.call('GET', url(pages[0].id));
  assert.equal(failed.statusCode, 409, failed.body); assert.equal(failed.json().error, 'page_failed');
  assert.match(failed.json().message, /failed/i); assert.equal(/boom|internal detail/.test(failed.body), false, 'the stored error text is not repeated');
  assert.equal((await a.call('GET', url(pages[1].id))).json().error, 'not_ready', 'a queued page still says not_ready');
  await q("UPDATE field_documents SET access='owner' WHERE id=?", [pages[0].document_id]);
  const viewer = await loginKey(a, 'view-fx6@example.com', { permissions: ['jobs.view', 'documents.view'] });
  for (const p of pages) { const r = await app.inject({ method: 'GET', url: url(p.id), headers: viewer.H }); assert.equal(r.statusCode, 404, r.body); assert.equal(r.json().error, 'not_found', 'status of an owner-only sheet is not revealed'); }
});

test('fix7: a browser gets a result page, not JSON, for every refusal on the link', skip, async () => {
  const a = await account('fx7@example.com', 'fx7.example');
  const l = await linkFor(a);
  const token = pathOf(l.upload_url).split('/').pop();
  const m = multipart({}, [pdfFile()]);
  const post = (url, body = m) => app.inject({ method: 'POST', url, headers: { ...body.headers, ...accept }, payload: body.payload });
  const bad = await post(`/api/v1/field/upload/${tampered(token)}`);
  assert.equal(bad.statusCode, 401); assert.match(bad.headers['content-type'], /text\/html/); assert.match(bad.body, /<h1>/); assert.equal(bad.body.trim().startsWith('{'), false);
  const expired = mintUploadToken({ workspaceId: a.scope.workspaceId, projectId: a.project.id, jobId: a.job.id, userId: a.user.id, sessionVersion: a.user.session_version }, Date.now() - UPLOAD_LINK_TTL_MS - 5000).token;
  const exp = await post(`/api/v1/field/upload/${expired}`);
  assert.equal(exp.statusCode, 410); assert.match(exp.headers['content-type'], /text\/html/);
  const notPdf = await post(pathOf(l.upload_url), multipart({}, [pdfFile(Buffer.from('nope'))]));
  assert.equal(notPdf.statusCode, 415); assert.match(notPdf.headers['content-type'], /text\/html/); assert.match(notPdf.body, /Not uploaded/);
  const chunked = await app.inject({ method: 'POST', url: pathOf(l.upload_url), headers: { ...m.headers, ...accept, 'transfer-encoding': 'chunked' }, payload: Readable.from([m.payload]) });
  assert.equal(chunked.statusCode, 411); assert.match(chunked.headers['content-type'], /text\/html/);
  assert.equal(bad.body.includes(token.slice(0, 30)), false);
});

test('fix8: deduped bytes answer 200 on the link even when the takeoff is created by this call', skip, async () => {
  const a = await account('fx8@example.com', 'fx8.example');
  const l = await linkFor(a);
  assert.equal((await a.upload(a.job.id, [pdfFile()])).statusCode, 201); // stored, not opened
  const first = await postToLink(l.upload_url, [pdfFile()]);
  assert.equal(first.json().deduped, true); assert.equal(first.json().created, true);
  assert.equal(first.statusCode, 200, 'deduped bytes are 200');
});

test('N4: a file over the limit that passes the gate is refused with the result page for a browser, JSON otherwise', skip, async () => {
  const a = await account('n4@example.com', 'n4.example');
  const l = await linkFor(a);
  const m = multipart({}, [pdfFile(bigPdf())]); // 1.2 MB against FILE_MAX_MB=1: under the gate's allowance, over the parser's
  const html = await app.inject({ method: 'POST', url: pathOf(l.upload_url), headers: { ...m.headers, ...accept }, payload: m.payload });
  assert.equal(html.statusCode, 413, html.body); assert.match(html.headers['content-type'], /text\/html/); assert.match(html.body, /Not uploaded/); assert.match(html.body, /larger than 1 MB/);
  const json = await app.inject({ method: 'POST', url: pathOf(l.upload_url), headers: m.headers, payload: m.payload });
  assert.equal(json.statusCode, 413); assert.equal(json.json().error, 'too_large');
  assert.equal(await docCount(a), 0);
});

test('N1: the sheet reply carries image_px and region_pt that map a picture pixel to points (downscaled)', skip, async () => {
  const a = await account('n1@example.com', 'n1.example');
  const plan = await readyPlan(a); await rasterAll(plan.measure_id);
  const page = await one('SELECT id FROM field_plan_pages WHERE measure_id=? ORDER BY page_no LIMIT 1', [plan.measure_id]);
  const r = await a.call('GET', `/api/v1/field/plan/pages/${page.id}/image?max_edge=200`);
  const m = metaOf(r);
  const [w, h] = await jpegSize(r.rawPayload);
  assert.deepEqual(m.image_px, [w, h]);
  const [W, H] = m.sheet_size_pt;
  assert.deepEqual(m.region_pt, [0, 0, W, H]);
  // the last pixel column maps to the right edge of the sheet within one picture pixel, not to w / raster_px_per_pt
  assert.ok(Math.abs(m.region_pt[0] + w * (m.region_pt[2] - m.region_pt[0]) / m.image_px[0] - W) < 0.01);
});
