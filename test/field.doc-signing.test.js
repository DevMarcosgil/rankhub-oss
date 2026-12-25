// test/field.doc-signing.test.js — Request signature, the public /sign/<token> signing page, the owner view, Cancel and
// Sign as me (src/field/doc-signing.js). Same harness as test/field.documents.test.js; fake fixture names only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORAGE = path.join(os.tmpdir(), `rh-docsign-test-${process.pid}`);
process.env.FILE_STORAGE_DIR = STORAGE;
process.env.FILE_MAX_MB = '25';
delete process.env.FILE_DRIVE_PARENT_ID;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const docs = await import('../src/field/documents.js');
const files = await import('../src/field/files.js');
const signing = await import('../src/field/doc-signing.js');

// Outbound spy: any fetch (email/SMS provider, Drive, Google) during these tests is recorded and refused.
const outbound = [];
const realFetch = globalThis.fetch;
let app;
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (url) => { outbound.push(String(url)); throw new Error(`outbound call refused in test: ${url}`); };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); await fs.rm(STORAGE, { recursive: true, force: true }); });
beforeEach(async () => {
  await resetTables(); await fs.rm(STORAGE, { recursive: true, force: true }); outbound.length = 0;
  docs.deps.http = async (url) => { outbound.push(String(url)); throw new Error('drive refused in test'); };
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function multipart(fields, fileList = []) {
  const b = `----rhsign${Math.random().toString(16).slice(2)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of fileList) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${f.name}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.bytes, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${b}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
}
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}`, name: 'Pat Owner' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const job = await must('board', { action: 'create', customer_name: 'Dana Ross' });
  const m = multipart({ project: String(projectId), action: 'upload-document', job_id: String(job.id) }, [{ name: 'Repair agreement.pdf', bytes: PDF, type: 'application/pdf' }]);
  const up = await b.post(url('job'), m.payload, m.headers);
  assert.equal(up.statusCode, 200, up.body);
  const documentId = up.json().result.ids[0];
  return { workspaceId, userId, projectId, job, documentId, b, url, act, must };
}
const anon = () => createBrowser(app);
const request = (t, extra = {}) => t.must('job', { action: 'request-signature', job_id: t.job.id, document_id: t.documentId, signer_name: 'Casey Signer', signer_email: 'casey@example.com', ...extra });
// The public page posts a plain browser form (urlencoded), not JSON.
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const signForm = (extra = {}) => new URLSearchParams({ typed_name: 'Casey Signer', agree: '1', png: PNG_1PX, ...extra }).toString();
const signPost = (visitor, token, extra = {}, headers = {}) => visitor.post(`/sign/${token}`, signForm(extra), { ...FORM, ...headers });

test('Request signature creates a hashed one-time token, shows the link once and never stores the token', async () => {
  const a = await tenant('sign-owner-a@example.com');
  const made = await request(a);
  assert.match(made.token, signing.TOKEN_RE, '32 random bytes, base64url');
  assert.equal(made.url, `http://localhost:3000/sign/${made.token}`);
  const row = await one('SELECT * FROM field_document_sign_requests WHERE id=?', [made.id]);
  assert.equal(row.token, signing.tokenKey(made.token));
  assert.notEqual(row.token, made.token.slice(0, 32), 'only the hash is stored');
  assert.equal(row.status, 'pending'); assert.equal(row.signer_name, 'Casey Signer'); assert.equal(Number(row.document_id), a.documentId);
  const days = await one('SELECT TIMESTAMPDIFF(HOUR, NOW(), expires_at) AS h FROM field_document_sign_requests WHERE id=?', [made.id]);
  assert.ok(Number(days.h) >= 14 * 24 - 1 && Number(days.h) <= 14 * 24, 'default expiry is 14 days');
  // The browser form renders in place (no redirect) with the link; the next GET does not carry it.
  const html = await a.b.post(`/field/job?project=${a.projectId}`, { project: String(a.projectId), action: 'request-signature', job_id: String(a.job.id), tab: 'documents', document_id: String(a.documentId), signer_name: 'Robin Second', expires_days: '3' });
  assert.equal(html.statusCode, 200, html.body.slice(0, 300));
  const shown = /\/sign\/([A-Za-z0-9_-]{43})/.exec(html.body);
  assert.ok(shown, 'the link is on the page');
  assert.match(html.body, /shown once/);
  const again = await a.b.get(`/field/job?project=${a.projectId}&job=${a.job.id}&tab=documents`);
  assert.equal(again.statusCode, 200);
  assert.ok(!again.body.includes(shown[1]) && !again.body.includes(made.token), 'a later page never shows a token');
  assert.match(again.body, /Robin Second/); assert.match(again.body, /data-request-status="pending"/);
  const json = await a.b.get(a.url('job', `&job=${a.job.id}&tab=documents`));
  assert.ok(!json.body.includes(made.token));
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND kind='document' AND said LIKE 'Signature requested%'", [a.job.id]);
  assert.equal(log.length, 2);
  // Bad input is refused: name too short, expiry out of range.
  assert.equal((await a.act('job', { action: 'request-signature', job_id: a.job.id, document_id: a.documentId, signer_name: 'X' })).statusCode, 400);
  assert.equal((await a.act('job', { action: 'request-signature', job_id: a.job.id, document_id: a.documentId, signer_name: 'Casey', expires_days: '400' })).statusCode, 400);
});

test('GET /sign/<token> renders without login: document name, preview, signer name, canvas, typed name, I agree', async () => {
  const a = await tenant('sign-owner-b@example.com');
  const made = await request(a);
  const r = await app.inject({ method: 'GET', url: `/sign/${made.token}` });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.match(r.body, /Repair agreement\.pdf/); assert.match(r.body, /Casey Signer/);
  assert.match(r.body, /<canvas data-sign-pad/); assert.match(r.body, /name="typed_name"/); assert.match(r.body, /name="agree"/);
  assert.match(r.body, new RegExp(`<iframe src="/sign/${made.token}/file"`), 'pdf previews inline');
  assert.match(r.body, /name="_csrf"/, 'the public form carries the CSRF token like /b and /d');
  const file = await app.inject({ method: 'GET', url: `/sign/${made.token}/file` });
  assert.equal(file.statusCode, 200); assert.equal(file.headers['content-type'], 'application/pdf');
  assert.deepEqual(file.rawPayload, PDF);
});

test('POST /sign/<token> signs: signature row, hash of the file bytes, request signed, Job Log; a second POST is already signed', async () => {
  const a = await tenant('sign-owner-c@example.com');
  const made = await request(a);
  const visitor = anon();
  const r = await signPost(visitor, made.token, { typed_name: 'Casey Q. Signer' }, { 'user-agent': 'TestBrowser/1.0' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 400));
  assert.match(r.body, /it is signed/);
  const req = await one('SELECT * FROM field_document_sign_requests WHERE id=?', [made.id]);
  assert.equal(req.status, 'signed'); assert.ok(req.signed_signature_id); assert.ok(req.signed_at);
  const sig = await one('SELECT * FROM field_signatures WHERE id=?', [req.signed_signature_id]);
  assert.equal(sig.kind, 'document'); assert.equal(Number(sig.document_id), a.documentId);
  assert.equal(Number(sig.workspace_id), a.workspaceId); assert.equal(Number(sig.project_id), a.projectId);
  assert.equal(sig.sha256, files.sha256(PDF), 'hash matches the stored file bytes');
  assert.equal(sig.signer_name, 'Casey Q. Signer'); assert.equal(sig.signer_email, 'casey@example.com'); assert.equal(sig.user_agent, 'TestBrowser/1.0');
  assert.ok(sig.signer_ip);
  assert.deepEqual(Buffer.from(sig.png), Buffer.from(PNG_1PX.split(',')[1], 'base64'));
  const log = await one("SELECT said FROM field_log WHERE job_id=? AND kind='document' AND said LIKE 'Signed by%'", [a.job.id]);
  assert.match(log.said, /^Signed by Casey Q\. Signer \(requested for Casey Signer\) on "Repair agreement\.pdf"/);
  const second = await signPost(visitor, made.token);
  assert.equal(second.statusCode, 409); assert.match(second.body, /Already signed/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_signatures')).n), 1);
  assert.equal((await app.inject({ method: 'GET', url: `/sign/${made.token}` })).statusCode, 409);
  assert.equal((await app.inject({ method: 'GET', url: `/sign/${made.token}/file` })).statusCode, 409, 'the file closes with the link');
  // Owner view: signed-by, the signature image (authenticated), status signed.
  const page = await a.b.get(`/field/job?project=${a.projectId}&job=${a.job.id}&tab=documents`);
  assert.match(page.body, /Signed by <strong>Casey Q\. Signer<\/strong> on \d{4}-\d{2}-\d{2}/);
  assert.match(page.body, /data-request-status="signed"/);
  const img = await a.b.get(`/field/documents/signatures/${sig.id}/png`);
  assert.equal(img.statusCode, 200); assert.equal(img.headers['content-type'], 'image/png');
  const anonImg = await app.inject({ method: 'GET', url: `/field/documents/signatures/${sig.id}/png` });
  assert.notEqual(anonImg.statusCode, 200, 'the signature image needs a login');
  const list = await a.b.get(`/field/documents?project=${a.projectId}`);
  assert.match(list.body, /Signed by <strong>Casey Q\. Signer/, '/field/documents shows it too');
});

test('refusals: no drawing, no I agree, a bad token (404), an expired link (410) and a canceled request (410)', async () => {
  const a = await tenant('sign-owner-d@example.com');
  const made = await request(a);
  const visitor = anon();
  assert.equal((await signPost(visitor, made.token, { png: '' })).statusCode, 400);
  assert.equal((await signPost(visitor, made.token, { agree: '' })).statusCode, 400);
  assert.equal((await signPost(visitor, made.token, { png: 'data:image/png;base64,' + Buffer.from('not a png').toString('base64') })).statusCode, 400);
  const bad = signing.newToken();
  assert.equal((await app.inject({ method: 'GET', url: `/sign/${bad}` })).statusCode, 404);
  assert.equal((await signPost(visitor, bad)).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/sign/${bad}/file` })).statusCode, 404);
  // The first 32 hex chars of the stored key are not a token either.
  const row = await one('SELECT token FROM field_document_sign_requests WHERE id=?', [made.id]);
  assert.equal((await app.inject({ method: 'GET', url: `/sign/${row.token}` })).statusCode !== 200, true);

  await q('UPDATE field_document_sign_requests SET expires_at=DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE id=?', [made.id]);
  const exp = await app.inject({ method: 'GET', url: `/sign/${made.token}` });
  assert.equal(exp.statusCode, 410); assert.match(exp.body, /expired/);
  assert.equal((await signPost(visitor, made.token)).statusCode, 410);
  const owner = await a.b.get(`/field/job?project=${a.projectId}&job=${a.job.id}&tab=documents`);
  assert.match(owner.body, /data-request-status="expired"/);

  const two = await request(a, { signer_name: 'Jordan Later' });
  const cancel = await a.must('job', { action: 'cancel-signature', job_id: a.job.id, request_id: two.id });
  assert.equal(cancel.status, 'canceled');
  assert.equal((await one('SELECT status FROM field_document_sign_requests WHERE id=?', [two.id])).status, 'canceled');
  const gone = await app.inject({ method: 'GET', url: `/sign/${two.token}` });
  assert.equal(gone.statusCode, 410); assert.match(gone.body, /canceled/);
  assert.equal((await signPost(visitor, two.token)).statusCode, 410);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_signatures')).n), 0, 'nothing was signed');
  // An archived document closes its open links.
  const three = await request(a, { signer_name: 'Morgan Third' });
  await a.must('job', { action: 'archive-document', job_id: a.job.id, document_id: a.documentId });
  assert.equal((await app.inject({ method: 'GET', url: `/sign/${three.token}` })).statusCode, 410);
  assert.equal((await signPost(visitor, three.token)).statusCode, 410);
});

test('Sign as me signs in the app as the logged-in user, on the job page and on /field/documents', async () => {
  const a = await tenant('sign-owner-e@example.com');
  const r = await a.must('job', { action: 'sign-as-me', job_id: a.job.id, document_id: a.documentId, typed_name: 'Pat Owner', agree: '1', png: PNG_1PX });
  const sig = await one('SELECT * FROM field_signatures WHERE id=?', [r.signature_id]);
  assert.equal(sig.signer_name, 'Pat Owner'); assert.equal(sig.signer_email, 'sign-owner-e@example.com');
  assert.equal(sig.sha256, files.sha256(PDF)); assert.equal(sig.kind, 'document');
  assert.match((await one("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Signed by%'", [a.job.id])).said, /^Signed by Pat Owner \(in the app\)/);
  const r2 = await a.must('documents', { action: 'sign-as-me', document_id: a.documentId, typed_name: 'Pat Owner', agree: '1', png: PNG_1PX });
  assert.ok(r2.signature_id > r.signature_id);
  assert.equal((await a.act('job', { action: 'sign-as-me', job_id: a.job.id, document_id: a.documentId, typed_name: 'Pat Owner', png: PNG_1PX })).statusCode, 400, 'I agree is required');
  // The in-app pad is on the page; a browser form post redirects back to the Documents tab.
  const page = await a.b.get(`/field/job?project=${a.projectId}&job=${a.job.id}&tab=documents`);
  assert.match(page.body, /<summary>Sign as me<\/summary>/); assert.match(page.body, /<canvas data-sign-pad/);
  const form = await a.b.post(`/field/job?project=${a.projectId}`, { project: String(a.projectId), action: 'sign-as-me', job_id: String(a.job.id), tab: 'documents', document_id: String(a.documentId), typed_name: 'Pat Owner', agree: '1', png: PNG_1PX });
  assert.equal(form.statusCode, 302); assert.match(form.headers.location, /tab=documents/); assert.match(form.headers.location, new RegExp(`job=${a.job.id}`));
});

test('workspace scoping: B cannot request, cancel, sign or view A\'s documents; A\'s token signs only A\'s document', async () => {
  const a = await tenant('sign-owner-f@example.com');
  const b = await tenant('sign-owner-g@example.com');
  const made = await request(a);
  assert.equal((await b.act('job', { action: 'request-signature', job_id: b.job.id, document_id: a.documentId, signer_name: 'Casey Signer' })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'cancel-signature', job_id: b.job.id, request_id: made.id })).statusCode, 404);
  assert.equal((await b.act('documents', { action: 'sign-as-me', document_id: a.documentId, typed_name: 'Pat Owner', agree: '1', png: PNG_1PX })).statusCode, 404);
  assert.equal((await one('SELECT status FROM field_document_sign_requests WHERE id=?', [made.id])).status, 'pending');
  await signPost(anon(), made.token);
  const sigs = await q('SELECT workspace_id, project_id, document_id FROM field_signatures');
  assert.equal(sigs.length, 1);
  assert.deepEqual([Number(sigs[0].workspace_id), Number(sigs[0].project_id), Number(sigs[0].document_id)], [a.workspaceId, a.projectId, a.documentId]);
  const sigId = (await one('SELECT id FROM field_signatures')).id;
  assert.equal((await b.b.get(`/field/documents/signatures/${sigId}/png`)).statusCode, 404, 'another workspace cannot fetch the image');
  const bPage = await b.b.get(`/field/documents?project=${b.projectId}`);
  assert.ok(!bPage.body.includes('Casey Signer'), "B's page never lists A's requests");
});

test('a role without documents.edit cannot request or cancel; owner-only documents stay with the owner', async () => {
  const a = await tenant('sign-owner-h@example.com');
  const made = await request(a);
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)', [a.workspaceId, 'crew-h@example.com', 'x', 'Crew Member', 'member']);
  const role = await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [a.workspaceId, 'Viewer crew', JSON.stringify(['jobs.view', 'documents.view'])]);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [a.workspaceId, u.insertId, role.insertId]);
  const crew = createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` });
  const url = a.url('job');
  assert.equal((await crew.post(url, { action: 'request-signature', job_id: a.job.id, document_id: a.documentId, signer_name: 'Casey Signer' })).statusCode, 403);
  assert.equal((await crew.post(url, { action: 'cancel-signature', job_id: a.job.id, request_id: made.id })).statusCode, 403);
  const page = await crew.get(`/field/job?project=${a.projectId}&job=${a.job.id}&tab=documents`);
  assert.ok(!page.body.includes('<summary>Request signature</summary>'), 'the form is hidden without documents.edit');
  // Sign as me only needs documents.view.
  assert.equal((await crew.post(url, { action: 'sign-as-me', job_id: a.job.id, document_id: a.documentId, typed_name: 'Crew Member', agree: '1', png: PNG_1PX })).statusCode, 200);
  // Owner-only document: a member (even with documents.edit) cannot request on it.
  await a.must('job', { action: 'set-access', job_id: a.job.id, document_id: a.documentId, access: 'owner' });
  const u2 = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)', [a.workspaceId, 'crew-h2@example.com', 'x', 'Crew Two', 'member']);
  const crew2 = createBrowser(app, { cookie: `rh_session=${session(u2.insertId, a.workspaceId)}` });
  assert.equal((await crew2.post(url, { action: 'request-signature', job_id: a.job.id, document_id: a.documentId, signer_name: 'Casey Signer' })).statusCode, 403);
});

test('nothing is sent: no outbound call and no queued email or text during request, sign and cancel', async () => {
  const a = await tenant('sign-owner-i@example.com');
  const before = outbound.length;
  const jobsBefore = (await q('SELECT COALESCE(MAX(id), 0) AS id FROM jobs'))[0].id;
  const made = await request(a);
  await signPost(anon(), made.token);
  const two = await request(a, { signer_name: 'Jordan Later' });
  await a.must('job', { action: 'cancel-signature', job_id: a.job.id, request_id: two.id });
  await a.must('job', { action: 'sign-as-me', job_id: a.job.id, document_id: a.documentId, typed_name: 'Pat Owner', agree: '1', png: PNG_1PX });
  assert.deepEqual(outbound.slice(before), [], 'no fetch to any provider');
  const kinds = (await q('SELECT DISTINCT type FROM jobs WHERE id > ?', [jobsBefore])).map(r => r.type);
  assert.deepEqual(kinds.filter(k => k !== docs.MIRROR_JOB && k !== docs.PROCESS_JOB), [], 'signing may queue only document mirroring or PDF processing');
});
