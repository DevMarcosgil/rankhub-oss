// test/field.drive-optin.test.js — r10 drive track (2026-10-05).
// BUG-001: the photo, document and signed-proposal Drive mirrors copy into the real shared folder only for a project
// that opted in (Company settings > Drive, default off), and a missing or generic Job ID never finds or creates a
// folder by name. Migration 118 turns the opt-in on for acmeroofing.example, so live CRR is unchanged.
// BUG-012: merging jobs moves photos, photo pairs, photo reports and photo comments to the survivor, idempotently.
// Drive is a stub everywhere: no network. Run alone: node --test --test-concurrency=1 test/field.drive-optin.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-drive-optin-'));
process.env.FILE_STORAGE_DIR = STORE;
process.env.FIELD_DRIVE_ROOT_ID = 'ROOT-02-BIDS';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const jobsOrg = await import('../src/field/jobs-org.js');
const proposals = await import('../src/field/proposals.js');
const docs = await import('../src/field/documents.js');
const google = await import('../src/integrations/google.js');
const { tick } = await import('../src/jobs.js');
const photoMirror = await import('../src/jobs/field_photo_mirror.js');
const propMirror = await import('../src/jobs/field_proposal_mirror.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(async () => { await resetTables(); docs.deps.http = undefined; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (p, extra = '') => `/${p}?format=json&project=${projectId}${extra}`;
  const read = async (p, extra = '') => { const r = await b.get(url(p, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (p, payload) => b.post(url(p), payload);
  const must = async (p, payload) => { const r = await act(p, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function tenant(email, domain) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', domain || `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
const optIn = (t, on = true) => q('INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [t.workspaceId, `drive_mirror.project.${t.projectId}`, on ? '1' : '0']);
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
async function storedPhoto(t, jobId) {
  const file = path.join(STORE, `${crypto.randomUUID()}.jpg`);
  fs.writeFileSync(file, JPEG);
  const r = await q("INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, storage_path, upload_status, mime, original_name) VALUES (?,?,?,?,?,'stored','image/jpeg','IMG_1.jpg')", [t.workspaceId, t.projectId, jobId, crypto.randomUUID(), file]);
  return r.insertId;
}
// Records every Drive call; folder search finds nothing, creates return ids, uploads succeed.
function stubDrive() {
  const calls = []; let n = 0;
  const http = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body });
    const u = String(url);
    if (u.includes('uploadType=resumable')) return new Response('{}', { status: 200, headers: { location: 'https://upload.example/s1' } });
    if (u === 'https://upload.example/s1') return new Response(JSON.stringify({ id: 'photo-file' }), { status: 200 });
    if (u.includes('/upload/')) return new Response(JSON.stringify({ id: `file-${++n}` }), { status: 200 });
    if ((init.method || 'GET') === 'POST') return new Response(JSON.stringify({ id: `fold-${++n}` }), { status: 200 });
    return new Response(JSON.stringify({ files: [] }), { status: 200 });
  };
  photoMirror.mirrorDeps.http = http; photoMirror.mirrorDeps.token = async () => 'tok';
  propMirror.proposalMirrorDeps.http = http; propMirror.proposalMirrorDeps.token = async () => 'tok';
  return calls;
}
const runPhoto = (t, id) => photoMirror.mirrorPhoto({ workspace_id: t.workspaceId, payload: { photo_id: id }, failures: 0 });
async function signedProposal(t, jobId) {
  const jobRow = await one('SELECT job_code FROM field_jobs WHERE id=?', [jobId]);
  const r = await q("INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, options, status) VALUES (?,?,?,?,'[]','signed')", [t.workspaceId, t.projectId, 1, jobId]);
  const rel = proposals.pdfRel(t.workspaceId, jobRow.job_code, `Proposal-${r.insertId}-signed.pdf`);
  await proposals.writeStored(rel, Buffer.from('%PDF-1.7\n%%EOF\n'));
  await q('UPDATE field_proposals SET signed_pdf_path=? WHERE id=?', [rel, r.insertId]);
  return r.insertId;
}
const runProposal = (t, id) => propMirror.mirrorSignedProposal({ workspace_id: t.workspaceId, payload: { proposal_id: id } });
async function runJobs(max = 6) { for (let i = 0; i < max; i++) { await tick({ budgetMs: 20000 }); if (!(await one('SELECT id FROM jobs WHERE state IN ("queued","running") LIMIT 1'))) return; } }

// ---------- BUG-001 ----------
test('BUG-001 photos: a project that never opted in copies nothing to Drive (no Drive call, photo stays stored); opted in, it copies', async () => {
  const t = await tenant('photo-off@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Dana Ross' });
  const id = await storedPhoto(t, job.id);
  const calls = stubDrive();
  const out = await runPhoto(t, id);
  assert.deepEqual(out, { done: true, result: { skipped: 'drive_off' } });
  assert.equal(calls.length, 0, 'not one Drive call for a project that did not opt in');
  const row = await one('SELECT upload_status, storage_path FROM field_photos WHERE id=?', [id]);
  assert.equal(row.upload_status, 'stored');
  assert.ok(fs.existsSync(row.storage_path), 'the original stays on disk');
  assert.equal((await one('SELECT drive_folder_id FROM field_jobs WHERE id=?', [job.id])).drive_folder_id, null, 'no folder linked');
  await optIn(t, false);
  assert.equal((await runPhoto(t, id)).result.skipped, 'drive_off', 'an explicit off is off');
  await optIn(t);
  const on = await runPhoto(t, id);
  assert.equal(on.result.drive_file_id, 'photo-file');
  assert.ok(calls.some(c => c.url.startsWith('https://www.googleapis.com/drive/v3/files?') && (new URL(c.url).searchParams.get('q') || '').includes("'ROOT-02-BIDS' in parents")), 'the job folder is looked up under the shared root');
});

test('BUG-001 photos: the daily sweep re-queues only photos of opted-in projects', async () => {
  const off = await tenant('sweep-off@example.com');
  const on = await tenant('sweep-on@example.com');
  await optIn(on);
  const jOff = await field.createJobTx(off.scope, { customer_name: 'Lee Park' });
  const jOn = await field.createJobTx(on.scope, { customer_name: 'Kim Vale' });
  await storedPhoto(off, jOff.id);
  const keep = await storedPhoto(on, jOn.id);
  await q("DELETE FROM jobs WHERE type='field/photo-mirror'");
  const out = await photoMirror.sweepStoredPhotos();
  assert.equal(out.queued, 1);
  const queued = await q("SELECT payload FROM jobs WHERE type='field/photo-mirror'");
  assert.equal(queued.length, 1);
  const payload = typeof queued[0].payload === 'string' ? JSON.parse(queued[0].payload) : queued[0].payload;
  assert.equal(payload.photo_id, keep);
});

test('BUG-001 photos: a generic Job ID never searches for or creates a folder by name, even opted in; a linked folder is still used', async () => {
  const t = await tenant('photo-generic@example.com');
  await optIn(t);
  const job = await field.createJobTx(t.scope, { customer_name: 'Ann Generic', job_code: '26-01-A' });
  const id = await storedPhoto(t, job.id);
  const calls = stubDrive();
  assert.deepEqual(await runPhoto(t, id), { done: true, result: { skipped: 'generic_job_id' } });
  assert.equal(calls.length, 0, 'no folder search, no folder create');
  assert.equal((await one('SELECT upload_status FROM field_photos WHERE id=?', [id])).upload_status, 'stored');
  await q('UPDATE field_jobs SET drive_folder_id=? WHERE id=?', ['LINKED-FOLDER', job.id]);
  const out = await runPhoto(t, id);
  assert.equal(out.result.drive_file_id, 'photo-file');
  const made = calls.filter(c => c.method === 'POST' && !c.url.includes('upload')).map(c => JSON.parse(c.body));
  assert.deepEqual(made.map(m => [m.name, m.parents[0]]), [['Photos', 'LINKED-FOLDER']], 'only the Photos subfolder inside the linked folder');
});

test('BUG-001 proposals: no signed PDF reaches Drive unless the project opted in; a generic Job ID creates no folder', async () => {
  const t = await tenant('prop-off@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Zinnia Zelda' });
  const id = await signedProposal(t, job.id);
  const calls = stubDrive();
  assert.deepEqual(await runProposal(t, id), { done: true, result: { skipped: 'drive_off' } });
  assert.equal(calls.length, 0);
  assert.equal((await one('SELECT drive_file_id FROM field_proposals WHERE id=?', [id])).drive_file_id, null);
  await optIn(t);
  assert.equal((await runProposal(t, id)).result.drive_file_id != null, true);

  const g = await field.createJobTx(t.scope, { customer_name: 'Gen Eric', job_code: '26-14-Job' });
  const gid = await signedProposal(t, g.id);
  const before = calls.length;
  assert.deepEqual(await runProposal(t, gid), { done: true, result: { skipped: 'generic_job_id' } });
  assert.equal(calls.length, before, 'no Drive call for a generic Job ID');
});

test('BUG-001 documents: a project that did not opt in sends nothing to Drive and the row says why; project-level and generic-Job-ID documents create no folder', async () => {
  const t = await tenant('docs-off@example.com');
  await google.saveConnector(t.workspaceId, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000 });
  const calls = [];
  docs.deps.http = async (url, init = {}) => { calls.push({ url: String(url), method: init.method || 'GET' }); return new Response(JSON.stringify({ id: 'x', files: [] }), { status: 200 }); };
  const job = await t.must('field/board', { action: 'create', customer_name: 'Dana Ross' });
  // Insert a document row directly (bytes are not needed for a gate that stops before reading them).
  const ins = (jobId, name) => q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?, 'text/plain', 5, ?, ?, 'team')", [t.workspaceId, t.projectId, jobId, name, 'a'.repeat(64), `${t.workspaceId}/${t.projectId}/aa/${'a'.repeat(64)}`]);
  const d1 = (await ins(job.id, 'one.txt')).insertId;
  const queueMirror = id => docs.enqueueMirror({ id, workspace_id: t.workspaceId, project_id: t.projectId });
  await queueMirror(d1);
  await runJobs();
  assert.equal(calls.filter(c => c.url.includes('googleapis.com/drive') || c.url.includes('googleapis.com/upload')).length, 0, 'no Drive call');
  assert.match((await one('SELECT drive_error FROM field_documents WHERE id=?', [d1])).drive_error, /off for this project/);

  await optIn(t);
  const d2 = (await ins(null, 'project-level.txt')).insertId;
  const g = await field.createJobTx(t.scope, { customer_name: 'Ann Generic', job_code: '26-01-A' });
  const d3 = (await ins(g.id, 'generic.txt')).insertId;
  for (const id of [d2, d3]) await queueMirror(id);
  await runJobs();
  assert.equal(calls.filter(c => c.method === 'POST' && c.url.includes('/drive/v3/files')).length, 0, 'no folder created for a project-level or generic document');
  assert.match((await one('SELECT drive_error FROM field_documents WHERE id=?', [d2])).drive_error, /only documents on a job/);
  assert.match((await one('SELECT drive_error FROM field_documents WHERE id=?', [d3])).drive_error, /too generic/);
});

test('BUG-001 Company settings > Drive: owner/admin turn it on and off per project; a member is refused (403); default off', async () => {
  const a = await tenant('settings-drive@example.com');
  const vm = await a.read('field/settings', '&tab=drive');
  assert.equal(vm.extra.tab, 'drive');
  assert.equal(vm.extra.drive.on, false, 'default off');
  await a.must('field/settings', { action: 'set-drive-mirror', on: '1' });
  assert.equal((await one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [a.workspaceId, `drive_mirror.project.${a.projectId}`])).v, '1');
  assert.equal((await a.read('field/settings', '&tab=drive')).extra.drive.on, true);
  const html = await a.b.get(`/field/settings?project=${a.projectId}&tab=drive`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Turn off Drive copies/);
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [a.workspaceId, 'crew-drive@example.com', hashPassword('longenough123'), 'member']);
  const m = member({ workspaceId: a.workspaceId, userId: r.insertId, projectId: a.projectId });
  assert.equal((await m.act('field/settings', { action: 'set-drive-mirror', on: '0' })).statusCode, 403);
  assert.equal((await one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [a.workspaceId, `drive_mirror.project.${a.projectId}`])).v, '1', 'unchanged');
  await a.must('field/settings', { action: 'set-drive-mirror', on: '0' });
  assert.equal((await a.read('field/settings', '&tab=drive')).extra.drive.on, false);
});

test('BUG-001 migration 118 turns Drive copies on for acmeroofing.example only, and replays safely', async () => {
  const crr = await tenant('crr@example.com', 'acmeroofing.example');
  const other = await tenant('mgr@example.com', 'acmeproperty.example');
  const sql = fs.readFileSync(path.join(process.cwd(), 'migrations', '118_field_drive_optin.sql'), 'utf8');
  assert.match(sql, /^-- resumable/);
  const stmts = sql.split('\n').filter(l => !l.startsWith('--')).join('\n').split(';').map(s => s.trim()).filter(Boolean);
  for (let i = 0; i < 2; i++) for (const s of stmts) await q(s);
  const kv = async t => (await one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [t.workspaceId, `drive_mirror.project.${t.projectId}`]))?.v ?? null;
  assert.equal(await kv(crr), '1');
  assert.equal(await kv(other), null);
  // An owner who later turned CRR off keeps it off on a replay.
  await optIn(crr, false);
  for (const s of stmts) await q(s);
  assert.equal(await kv(crr), '0');
});

test('BUG-001 driveFolderName: real Job IDs pass; missing, generic and test IDs do not', async () => {
  const { driveFolderName } = await import('../src/field/drive-gate.js');
  for (const ok of ['26-92-Smith', '26-07-Ng', '25-14-Smith-Jones', '26-03-OBrien']) assert.equal(driveFolderName(ok), ok, ok);
  for (const bad of [null, undefined, '', '   ', '26-01-A', '26-14-Job', '26-01', '2614', '26-03-Test', '26-03-Smith-TEST', 'Customer', '26-01-Demo', 'TBD']) assert.equal(driveFolderName(bad), null, String(bad));
});

// ---------- BUG-012 ----------
test('BUG-012 merge: photos, photo pairs, photo reports and photo comments move to the survivor; a repeat merge changes nothing', async () => {
  const t = await tenant('merge-photos@example.com');
  const d1 = await field.createJobTx(t.scope, { customer_name: 'Mia Keep' });
  const d2 = await field.createJobTx(t.scope, { contact_id: d1.contact_id });
  const p1 = await storedPhoto(t, d2.id);
  const p2 = await storedPhoto(t, d2.id);
  const pair = (await q('INSERT INTO field_photo_pairs (workspace_id, project_id, job_id, before_photo_id, after_photo_id) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, d2.id, p1, p2])).insertId;
  const rep = (await q("INSERT INTO field_photo_reports (workspace_id, project_id, job_id, title, photo_ids) VALUES (?,?,?,?,?)", [t.workspaceId, t.projectId, d2.id, 'Roof report', JSON.stringify([p1, p2])])).insertId;
  const com = (await q("INSERT INTO field_photo_comments (workspace_id, project_id, photo_id, job_id, author, body) VALUES (?,?,?,?,?,?)", [t.workspaceId, t.projectId, p1, d2.id, 'Owner', 'Nice'])).insertId;
  const rev = (await one('SELECT revision FROM field_photos WHERE id=?', [p1])).revision;
  const out = await jobsOrg.mergeJobs(t.scope, { job_id: d1.id, merge_job_id: d2.id });
  assert.equal(out.moved.field_photos, 2);
  assert.equal(out.moved.field_photo_pairs, 1);
  assert.equal(out.moved.field_photo_reports, 1);
  assert.equal(out.moved.field_photo_comments, 1);
  for (const [table, id] of [['field_photos', p1], ['field_photos', p2], ['field_photo_pairs', pair], ['field_photo_reports', rep], ['field_photo_comments', com]]) {
    assert.equal(Number((await one(`SELECT job_id FROM ${table} WHERE id=?`, [id])).job_id), d1.id, `${table} ${id} is on the survivor`);
  }
  assert.ok((await one('SELECT revision FROM field_photos WHERE id=?', [p1])).revision > rev, 'a moved photo bumps its revision so a stale edit form 409s');
  const log = await one("SELECT said FROM field_log WHERE job_id=? AND kind='merge' ORDER BY id DESC LIMIT 1", [d1.id]);
  assert.match(log.said, /2 photos/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photos WHERE job_id=?', [d2.id])).n), 0, 'nothing left on the trashed duplicate');
  const again = await jobsOrg.mergeJobs(t.scope, { job_id: d1.id, merge_job_id: d2.id });
  assert.equal(again.already_merged, true);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photos WHERE job_id=?', [d1.id])).n), 2);
});

test('BUG-012 merge: photos of another project are never touched', async () => {
  const t = await tenant('merge-scope@example.com');
  const d1 = await field.createJobTx(t.scope, { customer_name: 'Ola Keep' });
  const d2 = await field.createJobTx(t.scope, { contact_id: d1.contact_id });
  const stray = (await q("INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid) VALUES (?,?,?,?)", [t.workspaceId + 1000, t.projectId + 1000, d2.id, crypto.randomUUID()])).insertId;
  await jobsOrg.mergeJobs(t.scope, { job_id: d1.id, merge_job_id: d2.id });
  assert.equal(Number((await one('SELECT job_id FROM field_photos WHERE id=?', [stray])).job_id), d2.id);
});
