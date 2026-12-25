// test/account.export.test.js - R5b (migration 261): the whole-account data export. Real app, real test database, synthetic data.
// MUST-FAIL fixtures: an admin / member / API key / logged-out visitor asking for an export or opening one, another workspace's
// owner opening this one, a wrong / expired token, and the ZIP holding any other workspace's row, any password hash, API key row,
// share token or webhook secret.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import mysql from 'mysql2/promise';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-export-'));
process.env.FILE_STORAGE_DIR = STORE;
// A machine with GOOGLE_MAPS_API_KEY geocodes the seeded job address inside the create transaction.
// That fetch has no deadline, so seed() never returns and the file sits until the suite cap.
process.env.GEOCODE_ENABLED = '0';
const OriginalDate = Date;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool, getPool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const X = await import('../src/account-export.js');
const { zipEntries } = await import('../src/util/zip.js');
const { createKey } = await import('../src/api/keys.js');
const { jobTypes } = await import('../src/jobs.js');
await import('../src/jobs/account_export.js');
const share = await import('../src/field/share.js');
const field = await import('../src/field/store.js');

let app;
const TEST_MS = 30_000;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
beforeEach(async () => { await resetTables(); X.deps.mail = undefined; }, { timeout: TEST_MS });
afterEach(() => {
  X.deps.mail = undefined;
  X.deps.lockWaitSeconds = 20;
  X.deps.getConnection = undefined;
  X.deps.restoreLockWait = undefined;
  // A fake clock left installed (here or by a helper this file loads) keeps later waits and session
  // checks on the wrong time, and an un-restored timer mock keeps the process alive.
  if (Date !== OriginalDate) globalThis.Date = OriginalDate;
});
function checkedOut(pool) {
  const core = pool.pool;
  if (!core?._allConnections || !core?._freeConnections) return null;
  return core._allConnections.length - core._freeConnections.length;
}
after(async () => {
  await app?.close();
  // mysql2 3.24 pool.end() closes checked-out connections too, so it cannot be the leak signal.
  const busy = checkedOut(getPool());
  await closePool();
  fs.rmSync(STORE, { recursive: true, force: true });
  if (busy > 0) throw new Error(`${busy} pooled connection(s) still checked out`);
});

// The browser is minted once, then seed() and runExport() read every table. An hour-long session
// dies during a slow schema scan; the security hook then answers 302 to /login instead of the ZIP.
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
async function tenant(email, label) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `Acme ${label}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, `${label} Brand`, `${label.toLowerCase()}.example`]);
  return { workspaceId, userId, pid: Number(p.insertId), b: browser(userId, workspaceId), email };
}
async function addUser(t, email, role) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), `${role} person`, role]);
  return { id: Number(r.insertId), b: browser(Number(r.insertId), t.workspaceId) };
}
const contact = (t, name, email) => q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, t.pid, name, email]);
const unzip = (file) => Object.fromEntries(zipEntries(fs.readFileSync(file)).map((e) => [e.name, e.data.toString('utf8')]));

function oneSlotPool() {
  const u = new URL(process.env.DATABASE_URL);
  return mysql.createPool({
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ''), connectionLimit: 1, waitForConnections: true, timezone: 'Z',
  });
}
async function checkoutNow(pool) {
  return Promise.race([
    pool.getConnection(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('connection was not released')), 1000)),
  ]);
}
async function sessionOf(conn) {
  const [rows] = await conn.query('SELECT CONNECTION_ID() AS id, @@SESSION.lock_wait_timeout AS t');
  return { id: Number(rows[0].id), t: Number(rows[0].t) };
}

// A workspace A with data and secrets, a workspace B with data that must never appear.
async function seed() {
  const a = await tenant('owner-a@export.test', 'Alpha'); const b = await tenant('owner-b@export.test', 'Bravo');
  await contact(a, 'Alice Alpha', 'alice@alpha.test'); await contact(a, '=HYPERLINK("http://x")', 'formula@alpha.test'); await contact(b, 'Bea Bravo', 'bea@bravo.test');
  await q('INSERT INTO keywords (project_id, keyword) VALUES (?,?)', [a.pid, 'alpha roof repair']); await q('INSERT INTO keywords (project_id, keyword) VALUES (?,?)', [b.pid, 'bravo secret keyword']);
  const key = await createKey({ workspaceId: a.workspaceId, userId: a.userId, name: 'Alpha key', scopes: ['read'] });
  const job = await field.createJobTx({ workspaceId: a.workspaceId, projectId: a.pid, userId: a.userId }, { customer_name: 'Rita Roof', address: '1427 Maple Lane, Richmond, KY 40475' });
  const showcase = await share.createShareLink({ workspaceId: a.workspaceId, projectId: a.pid, userId: a.userId }, { kind: 'showcase', job_id: job.id, title: 'Alpha showcase' });
  await q("INSERT INTO crm_webhook_endpoints (workspace_id, project_id, name, url, secret) VALUES (?,?,'hook','https://hooks.example/x',?)", [a.workspaceId, a.pid, 'whsec_ALPHA_SIGNING_SECRET_0123456789abcdef0123456789abcdef']);
  // photos: one small (copied into the ZIP) and one large (manifest only)
  fs.mkdirSync(path.join(STORE, 'photos'), { recursive: true });
  fs.writeFileSync(path.join(STORE, 'photos', 'small.jpg'), Buffer.from('SMALLPHOTO-BYTES'));
  fs.writeFileSync(path.join(STORE, 'photos', 'big.jpg'), Buffer.alloc(300 * 1024, 7));
  const ph = (name, rel, bytes) => q("INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, original_name, mime, bytes, sha256, storage_path, drive_url) VALUES (?,?,?,?,?,'image/jpeg',?,?,?,?)",
    [a.workspaceId, a.pid, job.id, crypto.randomUUID(), name, bytes, crypto.randomBytes(32).toString('hex'), rel, `https://drive.example/${name}`]);
  const small = await ph('small.jpg', 'photos/small.jpg', 16); const big = await ph('big.jpg', 'photos/big.jpg', 300 * 1024);
  await q("INSERT INTO field_photos (workspace_id, project_id, client_uuid, original_name, storage_path, bytes) VALUES (?,?,?,?,?,?)", [b.workspaceId, b.pid, crypto.randomUUID(), 'bravo-photo.jpg', 'photos/small.jpg', 16]);
  return { a, b, key, showcase, small: Number(small.insertId), big: Number(big.insertId) };
}

test('the job type is registered, and the migration created the table', { timeout: TEST_MS }, async () => {
  assert.ok(jobTypes().includes('account_export'));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM account_exports')).n), 0);
});

test('only the workspace owner can ask for an export: admin, member, viewer, API key and logged-out are refused and nothing is queued', { timeout: TEST_MS }, async () => {
  const a = await tenant('owner@export.test', 'Alpha');
  for (const role of ['admin', 'member', 'viewer']) {
    const u = await addUser(a, `${role}@export.test`, role);
    const r = await u.b.post('/settings/export', {});
    assert.equal(r.statusCode, 403, `${role}: ${r.body}`);
    const page = await u.b.get('/settings/export');
    assert.ok([200, 403].includes(page.statusCode), `${role} page: ${page.statusCode}`); assert.doesNotMatch(page.body, /Start an export/, 'the start button is never shown to a non-owner');
  }
  const key = await createKey({ workspaceId: a.workspaceId, userId: a.userId, name: 'k', scopes: ['read', 'write', 'run', 'publish'] });
  const viaKey = await app.inject({ method: 'POST', url: '/settings/export', headers: { authorization: `Bearer ${key.raw}` } });
  assert.ok([401, 403].includes(viaKey.statusCode), `an API key cannot export: ${viaKey.statusCode}`);
  const anon = await createBrowser(app).post('/settings/export', {});
  assert.ok([302, 401, 403].includes(anon.statusCode)); assert.notEqual(anon.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM account_exports')).n), 0);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='account_export'")).n), 0);
});

test('the owner asks: a row and a background job are made, a second ask while one runs is not doubled, and the request is in the activity log', { timeout: TEST_MS }, async () => {
  const a = await tenant('owner@export.test', 'Alpha');
  const page = await a.b.get('/settings/export');
  assert.equal(page.statusCode, 200); assert.match(page.body, /Start an export/);
  const r = await a.b.post('/settings/export', {});
  assert.equal(r.statusCode, 302); assert.match(decodeURIComponent(r.headers.location), /Export started/);
  const row = await one('SELECT * FROM account_exports');
  assert.equal(row.status, 'queued'); assert.equal(Number(row.workspace_id), a.workspaceId); assert.equal(Number(row.requested_by), a.userId);
  const job = await one("SELECT * FROM jobs WHERE type='account_export'");
  assert.equal(Number(job.workspace_id), a.workspaceId); assert.equal(Number(row.queue_id), Number(job.id));
  const again = await a.b.post('/settings/export', {});
  assert.match(decodeURIComponent(again.headers.location), /already being built/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM account_exports')).n), 1);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='account_export'")).n), 1);
  const act = await one("SELECT * FROM crm_activity WHERE action='account.export.requested'");
  assert.equal(Number(act.actor_id), a.userId); assert.equal(Number(act.entity_id), Number(row.id));
});

test('the built ZIP holds this workspace and nothing else: no other workspace row, password hash, API key, webhook secret or raw share token', { timeout: TEST_MS }, async () => {
  const { a, b, key, showcase } = await seed();
  await q("INSERT INTO ros_learning_records(workspace_id,project_id,user_id,track,progress,sharing) VALUES (?,?,?,'roof',?,1)",
    [a.workspaceId,a.pid,a.userId,JSON.stringify({books:[{file:'PRIVATE_TRAINING_BOOKMARK'}]})]);
  const sent = [];
  X.deps.mail = { isConfigured: () => true, sendMail: async (m) => { sent.push(m); return { sent: true }; } };
  const req = await X.requestExport({ workspaceId: a.workspaceId, userId: a.userId });
  const result = await X.runExport(req.id, a.workspaceId);
  assert.equal(result.ready, true, JSON.stringify(result)); assert.equal(result.emailed, true);
  const row = await one('SELECT * FROM account_exports WHERE id=?', [req.id]);
  assert.equal(row.status, 'ready');
  assert.ok(new Date(row.expires_at) > new Date(Date.now() + 47 * 3600 * 1000) && new Date(row.expires_at) < new Date(Date.now() + 49 * 3600 * 1000), '48 hours');
  const files = unzip(row.file_path);
  const names = Object.keys(files);
  for (const n of ['README.txt', 'manifest.json', 'crm_contacts.csv', 'keywords.csv', 'users.csv', 'projects.csv', 'field_photos.csv', 'files/manifest.csv']) assert.ok(names.includes(n), `${n} is in the ZIP`);
  assert.match(files['crm_contacts.csv'], /Alice Alpha/); assert.match(files['keywords.csv'], /alpha roof repair/);
  assert.match(files['crm_contacts.csv'], /'=HYPERLINK/, 'a formula cell is stored as text');

  const all = Object.values(files).join('\n');
  for (const gone of ['Bea Bravo', 'bea@bravo.test', 'bravo secret keyword', 'owner-b@export.test', 'Bravo Brand', 'bravo-photo.jpg']) assert.doesNotMatch(all, new RegExp(gone), `${gone} (another workspace) is not in the ZIP`);
  const pw = await one('SELECT password_hash FROM users WHERE id=?', [a.userId]);
  assert.doesNotMatch(all, new RegExp(pw.password_hash.replace(/[$.*+?^{}()|[\]\\]/g, '\\$&')), 'no password hash');
  assert.doesNotMatch(files['users.csv'].split('\r\n')[0], /password|totp|session/);
  assert.match(files['users.csv'], /owner-a@export\.test/);
  assert.ok(!names.includes('api_keys.csv') && !names.includes('account_tokens.csv') && !names.includes('jobs.csv') && !names.includes('crm_webhook_endpoints.csv'), 'credential tables are not exported');
  assert.ok(!names.includes('ros_learning_records.csv'));
  assert.doesNotMatch(all, /PRIVATE_TRAINING_BOOKMARK/);
  assert.doesNotMatch(all, new RegExp(key.raw.slice(0, 16)), 'no API key'); assert.doesNotMatch(all, /whsec_ALPHA_SIGNING_SECRET/, 'no webhook secret');
  const link = await one('SELECT token, token_hash FROM field_share_links WHERE id=?', [showcase.id]);
  assert.ok(link.token && link.token_hash, 'the showcase link has a raw token and a hash in the database');
  assert.doesNotMatch(all, new RegExp(link.token), 'no raw share token'); assert.doesNotMatch(all, new RegExp(link.token_hash), 'no token hash');
  assert.match(files['field_share_links.csv'], /Alpha showcase/, 'the link row itself is exported, without its token columns');
  assert.doesNotMatch(files['field_share_links.csv'].split('\r\n')[0], /token/);

  const manifest = JSON.parse(files['manifest.json']);
  assert.ok(manifest.skipped.some((s) => s.table === 'api_keys'));
  assert.ok(manifest.tables.find((t) => t.table === 'crm_contacts').rows >= 2);
  assert.ok(manifest.tables.find((t) => t.table === 'users').columns_left_out.includes('password_hash'));
  assert.ok(!JSON.stringify(manifest).includes('Alice'), 'the manifest holds counts, not rows');

  // files: the small photo is copied, the large one is listed with its link only
  const fm = files['files/manifest.csv'];
  assert.match(fm, /small\.jpg/); assert.match(fm, /big\.jpg/); assert.match(fm, /https:\/\/drive\.example\/big\.jpg/);
  const copied = names.filter((n) => n.startsWith('files/photos/'));
  assert.equal(copied.length, 1); assert.match(copied[0], /small\.jpg$/); assert.equal(files[copied[0]], 'SMALLPHOTO-BYTES');
  assert.equal(manifest.files.copied_in_zip, 1); assert.equal(manifest.files.listed, 2);

  // the DB keeps only the hash of the emailed token; the email carries the working link
  assert.equal(sent.length, 1); assert.equal(sent[0].to, 'owner-a@export.test');
  const token = (sent[0].text.match(/\/settings\/export\/download\/([A-Za-z0-9_-]{43})/) || [])[1];
  assert.ok(token, 'the email holds the link');
  assert.ok(!JSON.stringify(await q('SELECT * FROM account_exports')).includes(token), 'the raw token is in no column');
  assert.equal(row.token_hint, token.slice(-6));
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='account.export.ready'"));
  const note = await one("SELECT * FROM crm_notifications WHERE user_id=? AND title LIKE 'Your data export is ready%'", [a.userId]);
  assert.ok(note); assert.equal(note.url, '/settings/export'); assert.ok(!String(note.url).includes(token));
  void b;
});

test('download: the owner button and the emailed link serve the ZIP; a non-owner, another workspace, a wrong token and a logged-out visitor do not', { timeout: TEST_MS }, async () => {
  const { a, b } = await seed();
  const sent = []; X.deps.mail = { isConfigured: () => true, sendMail: async (m) => { sent.push(m); return { sent: true }; } };
  const admin = await addUser(a, 'admin@export.test', 'admin');
  const req = await X.requestExport({ workspaceId: a.workspaceId, userId: a.userId });
  await X.runExport(req.id, a.workspaceId);
  const token = sent[0].text.match(/download\/([A-Za-z0-9_-]{43})/)[1];

  const btn = await a.b.post(`/settings/export/${req.id}/download`, {});
  assert.equal(btn.statusCode, 200, `owner download redirected to ${btn.headers.location || '(no location)'}`); assert.match(btn.headers['content-type'], /application\/zip/); assert.match(btn.headers['content-disposition'], /attachment/);
  assert.match(btn.headers['cache-control'], /no-store/);
  const bytes = btn.rawPayload; assert.equal(bytes[0], 0x50); assert.equal(bytes[1], 0x4b);
  assert.ok(zipEntries(bytes).some((e) => e.name === 'crm_contacts.csv'), 'the download is a real ZIP');

  const link = await a.b.get(`/settings/export/download/${token}`);
  assert.equal(link.statusCode, 200); assert.match(link.headers['content-type'], /application\/zip/);

  assert.equal((await admin.b.post(`/settings/export/${req.id}/download`, {})).statusCode, 403, 'an admin is not the owner');
  assert.equal((await admin.b.get(`/settings/export/download/${token}`)).statusCode, 403);
  assert.equal((await b.b.post(`/settings/export/${req.id}/download`, {})).statusCode, 404, 'another workspace owner cannot open it by id');
  assert.equal((await b.b.get(`/settings/export/download/${token}`)).statusCode, 404, 'nor with the link');
  assert.equal((await a.b.get(`/settings/export/download/${'A'.repeat(43)}`)).statusCode, 404);
  assert.equal((await a.b.get('/settings/export/download/short')).statusCode, 404);
  const anon = await createBrowser(app).get(`/settings/export/download/${token}`);
  assert.equal(anon.statusCode, 302); assert.match(anon.headers.location, /^\/login/);
  assert.doesNotMatch(String(anon.headers['content-type'] || ''), /zip/);
  const key = await createKey({ workspaceId: a.workspaceId, userId: a.userId, name: 'k', scopes: ['read'] });
  const viaKey = await app.inject({ method: 'GET', url: `/settings/export/download/${token}`, headers: { authorization: `Bearer ${key.raw}` } });
  assert.notEqual(viaKey.statusCode, 200, 'an API key cannot download an export');

  const dl = await q("SELECT detail FROM crm_activity WHERE action='account.export.downloaded' ORDER BY id");
  assert.equal(dl.length, 2); assert.match(dl[0].detail, /button/); assert.match(dl[1].detail, /emailed link/);
});

test('expiry: past its time the link, the button and the file are gone; asking again makes a new export and kills the older link', { timeout: TEST_MS }, async () => {
  const { a } = await seed();
  const sent = []; X.deps.mail = { isConfigured: () => true, sendMail: async (m) => { sent.push(m); return { sent: true }; } };
  const first = await X.requestExport({ workspaceId: a.workspaceId, userId: a.userId });
  await X.runExport(first.id, a.workspaceId);
  const token = sent[0].text.match(/download\/([A-Za-z0-9_-]{43})/)[1];
  const file = (await one('SELECT file_path FROM account_exports WHERE id=?', [first.id])).file_path;
  assert.ok(fs.existsSync(file));
  await q('UPDATE account_exports SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id=?', [first.id]);
  assert.equal((await a.b.get(`/settings/export/download/${token}`)).statusCode, 404, 'expired link');
  assert.equal((await a.b.post(`/settings/export/${first.id}/download`, {})).statusCode, 404, 'expired button');
  const page = await a.b.get('/settings/export');
  assert.equal(page.statusCode, 200);
  const row = await one('SELECT status, token_hash, file_path FROM account_exports WHERE id=?', [first.id]);
  assert.equal(row.status, 'expired'); assert.equal(row.token_hash, null); assert.equal(row.file_path, null);
  assert.ok(!fs.existsSync(file), 'the file is removed once the list is read after expiry');

  const second = await X.requestExport({ workspaceId: a.workspaceId, userId: a.userId });
  assert.notEqual(second.id, first.id);
  await X.runExport(second.id, a.workspaceId);
  assert.equal(sent.length, 2); assert.notEqual(sent[1].text.match(/download\/([A-Za-z0-9_-]{43})/)[1], token);
});

test('a build that fails is recorded without leaking the error to the page, ends the job, and a second run does nothing', { timeout: TEST_MS }, async () => {
  const a = await tenant('owner@export.test', 'Alpha');
  const bad = await q("INSERT INTO account_exports (workspace_id, requested_by, status) VALUES (?,?, 'queued')", [999999, a.userId]);
  const r = await X.runExport(Number(bad.insertId), 999999);
  assert.ok(r.error);
  const row = await one('SELECT * FROM account_exports WHERE id=?', [Number(bad.insertId)]);
  assert.equal(row.status, 'failed'); assert.doesNotMatch(row.error, /Workspace not found|ER_/); assert.match(row.error, /could not be built/);
  assert.deepEqual(await X.runExport(Number(bad.insertId), 999999), { skipped: true });
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='account.export.failed'"));
});

test('the build connection is free again after a finished ZIP and after a write that throws', { timeout: TEST_MS }, async () => {
  const { workspaceId } = await createWorkspaceWithOwner({ email: 'pool@export.test', password: 'longenough123', workspaceName: 'Pool' });
  const pool = oneSlotPool();
  X.deps.getConnection = () => pool.getConnection();
  try {
    await X.buildZip(workspaceId, path.join(STORE, 'released.zip'));
    (await checkoutNow(pool)).release();
    const blocker = path.join(STORE, 'not-a-directory');
    fs.writeFileSync(blocker, 'x');
    await assert.rejects(() => X.buildZip(workspaceId, path.join(blocker, 'out.zip')));
    (await checkoutNow(pool)).release();
  } finally { await pool.end(); }
});

test('lock_wait_timeout returns to the session value, and a failed restore drops the connection', { timeout: TEST_MS }, async () => {
  const { workspaceId } = await createWorkspaceWithOwner({ email: 'wait@export.test', password: 'longenough123', workspaceName: 'Wait' });
  const pool = oneSlotPool();
  X.deps.getConnection = () => pool.getConnection();
  const out = path.join(STORE, 'restored.zip');
  try {
    const first = await pool.getConnection();
    await first.query('SET SESSION lock_wait_timeout = 7');
    const before = await sessionOf(first);
    first.release();
    await X.buildZip(workspaceId, out);
    const again = await checkoutNow(pool);
    const after = await sessionOf(again);
    again.release();
    assert.equal(after.id, before.id, 'the same connection came back');
    assert.equal(after.t, 7, 'the session wait is restored, not the global default');

    X.deps.restoreLockWait = async () => { throw new Error('restore failed'); };
    await X.buildZip(workspaceId, out);
    const fresh = await checkoutNow(pool);
    const replaced = await sessionOf(fresh);
    fresh.release();
    assert.notEqual(replaced.id, before.id, 'a failed restore destroys the connection instead of returning it');
  } finally { await pool.end(); }
});

test('a held table lock is given up at the injected wait', { timeout: TEST_MS }, async () => {
  const { workspaceId } = await createWorkspaceWithOwner({ email: 'lock@export.test', password: 'longenough123', workspaceName: 'Lock' });
  const locker = await getPool().getConnection();
  const started = Date.now();
  try {
    await locker.query('LOCK TABLES workspaces WRITE');
    X.deps.lockWaitSeconds = 1;
    await assert.rejects(() => X.buildZip(workspaceId, path.join(STORE, 'locked.zip')), /lock/i);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `the wait was ${elapsed}ms, not about a second`);
    assert.ok(elapsed >= 500, `the wait returned in ${elapsed}ms, before the cap`);
  } finally {
    await locker.query('UNLOCK TABLES').catch(() => {});
    locker.release();
  }
});

test('schema discovery reads SHOW FULL TABLES and COLUMNS, does not join information_schema.TABLES, and skips views', { timeout: TEST_MS }, async () => {
  await q('CREATE OR REPLACE VIEW export_view_probe AS SELECT id, name FROM workspaces');
  try {
    const sqls = [];
    const tables = await X.schemaTables({
      async run(sql, params) { sqls.push(String(sql)); return q(sql, params); },
    });
    assert.equal(tables.has('export_view_probe'), false, 'a view is not a base table');
    assert.ok(tables.has('workspaces'));
    assert.ok(sqls.some((s) => /SHOW FULL TABLES/i.test(s)));
    assert.ok(sqls.some((s) => /information_schema\.COLUMNS/i.test(s)));
    assert.ok(!sqls.some((s) => /information_schema\.TABLES/i.test(s)));
    assert.ok(!sqls.some((s) => /\bJOIN\b/i.test(s)));
  } finally { await q('DROP VIEW IF EXISTS export_view_probe'); }
});

test('a failed lock-wait read still frees the only connection', { timeout: TEST_MS }, async () => {
  const pool = oneSlotPool();
  X.deps.getConnection = async () => {
    const conn = await pool.getConnection();
    const query = conn.query.bind(conn);
    conn.query = (sql, params, cb) => {
      if (typeof sql === 'string' && /select\s+@@session\.lock_wait_timeout/i.test(sql)) {
        const err = Object.assign(new Error('lock wait unreadable'), { code: 'ER_TEST' });
        if (typeof params === 'function') return params(err);
        if (typeof cb === 'function') return cb(err);
        return Promise.reject(err);
      }
      return query(sql, params, cb);
    };
    return conn;
  };
  try {
    await assert.rejects(() => X.buildZip(1, path.join(STORE, 'unread.zip')), /lock wait unreadable/);
    (await checkoutNow(pool)).release();
  } finally { await pool.end(); }
});

function fdsNaming(file) {
  const dir = '/proc/self/fd';
  const hits = [];
  for (const name of fs.readdirSync(dir)) {
    let target = '';
    try { target = fs.readlinkSync(path.join(dir, name)); } catch { continue; }
    if (target === file || target.startsWith(`${file} `)) hits.push(`${name} -> ${target}`);
  }
  return hits;
}

test('a ZIP write error removes the partial file and pipeline destroys the source', { timeout: TEST_MS }, async () => {
  const { workspaceId } = await createWorkspaceWithOwner({ email: 'disk@export.test', password: 'longenough123', workspaceName: 'Disk' });
  const out = path.join(STORE, 'partial.zip');
  const realWrite = fs.createWriteStream;
  const mark = Symbol('exportZip');
  const sources = [];
  const origPipe = Readable.prototype.pipe;
  // pipeline() reaches the file through Readable#pipe. A bare pipe() does not destroy that source when the write fails.
  Readable.prototype.pipe = function (dest, opts) {
    if (dest && dest[mark]) sources.push(this);
    return origPipe.call(this, dest, opts);
  };
  fs.createWriteStream = (...args) => {
    const stream = realWrite(...args);
    stream[mark] = true;
    const write = stream.write.bind(stream);
    stream.write = (chunk, enc, cb) => {
      if (typeof enc === 'function') { cb = enc; enc = undefined; }
      write(chunk, enc, () => stream.destroy(Object.assign(new Error('disk full'), { code: 'ENOSPC' })));
      return true;
    };
    return stream;
  };
  try {
    await assert.rejects(() => X.buildZip(workspaceId, out), /disk full/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fs.existsSync(out), false, 'the partial ZIP is removed');
    assert.ok(sources.length >= 1, 'the zip readable was piped to the file');
    assert.ok(sources.every((source) => source.destroyed === true), 'pipeline destroys the source when the write fails');
    assert.deepEqual(fdsNaming(out), [], 'no file descriptor still names the partial ZIP');
  } finally {
    Readable.prototype.pipe = origPipe;
    fs.createWriteStream = realWrite;
  }
});

test('a mid-read error ends the download and closes the file', { timeout: TEST_MS }, async () => {
  const a = await tenant('readerr@export.test', 'Read');
  X.deps.mail = { isConfigured: () => false, sendMail: async () => ({ sent: false }) };
  const req = await X.requestExport({ workspaceId: a.workspaceId, userId: a.userId });
  await X.runExport(req.id, a.workspaceId);
  const row = await one('SELECT file_path, file_bytes FROM account_exports WHERE id=?', [req.id]);
  const real = fs.createReadStream;
  let openFd;
  let closed = false;
  fs.createReadStream = (...args) => {
    const stream = real(...args);
    if (String(args[0]) === row.file_path) {
      stream.on('open', (fd) => { openFd = fd; });
      stream.on('close', () => { closed = true; openFd = undefined; });
      // The same path a file ReadStream takes when a later read fails: destroy, which closes the fd.
      stream.once('data', () => stream.destroy(new Error('read failed')));
    }
    return stream;
  };
  try {
    const started = Date.now();
    let cut = false;
    try {
      const btn = await a.b.post(`/settings/export/${req.id}/download`, {});
      cut = btn.rawPayload.length < Number(row.file_bytes);
    } catch (e) {
      cut = /destroyed|ECONNRESET|read failed/i.test(String(e.message));
    }
    assert.ok(Date.now() - started < 5000, 'the download returned');
    assert.ok(cut, 'the response was cut off');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(closed, true, 'the file stream closed');
    assert.equal(openFd, undefined, 'the file descriptor is closed');
  } finally { fs.createReadStream = real; }
});
