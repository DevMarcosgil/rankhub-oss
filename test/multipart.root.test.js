// test/multipart.root.test.js — the ONE root @fastify/multipart registration (integration 2026-10-04, photos + documents).
// The app boots with both the documents buffering and the photo upload streaming (a second registration used to throw
// FST_ERR_DEC_ALREADY_PRESENT), a multipart POST with a file to a non-Jobs tool is a clean 4xx (never a 500), plain
// multipart fields still reach a tool page, and a broken multipart body is a 400.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.FILE_MAX_MB = '1'; // read by src/config.js at import: a 2 MB document is over the cap
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app; let b; let projectId;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'mp@example.com', password: 'longenough123', workspaceName: 'WS mp' });
  projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'mp.example'])).insertId;
  b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
});

function multipart(fields, fileList = []) {
  const bnd = `----rhmp${Math.random().toString(16).slice(2)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${bnd}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of fileList) parts.push(Buffer.from(`--${bnd}\r\nContent-Disposition: form-data; name="${f.field || 'file'}"; filename="${f.name}"\r\nContent-Type: ${f.type || 'application/octet-stream'}\r\n\r\n`), f.bytes, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${bnd}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${bnd}` } };
}

test('the app boots with the root multipart and the photo routes (no FST_ERR_DEC_ALREADY_PRESENT)', async () => {
  assert.ok(app.hasRequestDecorator('isMultipart'));
  assert.ok(app.routeTable.some(r => r.method === 'POST' && r.url === '/api/v1/field/photos/upload'));
});

test('a multipart POST with a file to a non-Jobs tool is a clean 415, not a 500', async () => {
  const m = multipart({ project: String(projectId), action: 'run' }, [{ name: 'x.pdf', type: 'application/pdf', bytes: Buffer.from('%PDF-1.4\n') }]);
  const r = await b.post(`/seo/keyword-overview?format=json&project=${projectId}`, m.payload, m.headers);
  assert.equal(r.statusCode, 415, r.body.slice(0, 300));
  assert.match(r.body, /Jobs pages only/);
});

test('plain multipart fields (no file) on a non-Jobs tool reach the handler, never a 5xx', async () => {
  const m = multipart({ project: String(projectId) });
  const r = await b.post(`/seo/keyword-overview?format=json&project=${projectId}`, m.payload, m.headers);
  assert.ok(r.statusCode < 500, `${r.statusCode} ${r.body.slice(0, 300)}`);
});

test('a document over FILE_MAX_MB through the pre-CSRF buffering hook is a 413 (not a 400), and the next request still works', async () => {
  const { config } = await import('../src/config.js');
  assert.equal(config.files.maxMb, 1);
  const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(2 * 1024 * 1024, 0x41)]);
  const m = multipart({ project: String(projectId), action: 'upload-document' }, [{ name: 'big.pdf', type: 'application/pdf', bytes: big }]);
  const r = await b.post(`/field/job?format=json&project=${projectId}`, m.payload, m.headers);
  assert.equal(r.statusCode, 413, r.body.slice(0, 300));
  // The rejected stream was drained, not abandoned: the next multipart request is answered.
  const small = multipart({ project: String(projectId) });
  const next = await b.post(`/field/job?format=json&project=${projectId}`, small.payload, small.headers);
  assert.ok(next.statusCode < 500, `${next.statusCode} ${next.body.slice(0, 200)}`);
});

test('a broken multipart body is a 4xx', async () => {
  const r = await b.post(`/field/job?format=json&project=${projectId}`, Buffer.from('--nope\r\nContent-Disposition: form-data; name="a"\r\n\r\nunterminated'), { 'content-type': 'multipart/form-data; boundary=other' });
  assert.ok(r.statusCode >= 400 && r.statusCode < 500, `${r.statusCode} ${r.body.slice(0, 300)}`);
});
