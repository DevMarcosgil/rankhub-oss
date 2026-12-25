// test/field.reports.test.js — Photo Report / Daily Log / Progress Recap pages, public report page, text snippets (photos lane 5).
// MUST-FAIL fixture: a draft report's public token is not served (404).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-reports-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');
const reports = await import('../src/field/photo-reports.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const ADDRESS = '1427 Maple Lane, Richmond, KY 40475';
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `Acme Roofing ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { scope, b, pid: p.insertId };
}
async function jobWithPhotos(t, n = 3) {
  const job = await field.createJobTx(t.scope, { customer_name: 'Russ Smith', address: ADDRESS });
  const ids = [];
  for (let i = 0; i < n; i++) {
    const r = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage: 'after', caption: `Photo ${i + 1}`, thumb: JPEG, mime: 'image/jpeg', taken_at: `2026-10-0${i + 1}T15:00:00Z` });
    ids.push(r.id);
  }
  return { job, ids };
}
const okish = r => [200, 302, 303].includes(r.statusCode);

test('report create, edit, finalize through the page; each kind', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t);
  for (const kind of ['photo_report', 'daily_log', 'progress_recap']) {
    const r = await t.b.post(`/field/reports?project=${t.pid}`, { action: 'make-report', kind, job_id: job.id, title: `Rep ${kind}`, for_date: '2026-10-01', photo_ids: ids.join(',') });
    assert.ok(okish(r), r.body);
  }
  const rows = await q('SELECT * FROM field_photo_reports ORDER BY id');
  assert.deepEqual(rows.map(r => r.kind), ['photo_report', 'daily_log', 'progress_recap']);
  assert.ok(rows.every(r => r.status === 'draft' && !r.public_token));
  assert.equal((await t.b.get(`/field/reports?project=${t.pid}`)).statusCode, 200);

  const rep = rows[0];
  const edit = await t.b.get(`/field/reports?project=${t.pid}&report=${rep.id}`);
  assert.equal(edit.statusCode, 200);
  const saved = await t.b.post(`/field/reports?project=${t.pid}`, { action: 'save', id: rep.id, revision: rep.revision, title: 'Edited title', body_md: 'Roof **done**.' });
  assert.ok(okish(saved), saved.body);
  const after1 = await one('SELECT * FROM field_photo_reports WHERE id=?', [rep.id]);
  assert.equal(after1.title, 'Edited title');
  assert.equal(after1.revision, rep.revision + 1);
  const fin = await t.b.post(`/field/reports?project=${t.pid}`, { action: 'finalize', id: rep.id, revision: after1.revision, title: 'Edited title', body_md: 'Roof **done**.' });
  assert.ok(okish(fin), fin.body);
  const done = await one('SELECT * FROM field_photo_reports WHERE id=?', [rep.id]);
  assert.equal(done.status, 'final');
  assert.equal(done.public_token, null, 'the address is hashed at rest (migration 253)');
  assert.match(done.public_token_hash, /^[a-f0-9]{64}$/);
});

test('public report page: final = 200 (noindex, no address, print layout, JSON); MUST FAIL: draft public = 404', async () => {
  const t = await tenant('a@example.com');
  const { job, ids } = await jobWithPhotos(t);
  const draft = await reports.createReport(t.scope, { job_id: job.id, kind: 'photo_report', title: 'Draft one', photo_ids: ids });
  assert.equal(draft.public_token, null);
  const final = await reports.createReport(t.scope, { job_id: job.id, kind: 'photo_report', title: 'Smith roof report', body_md: 'Replaced the **flashing**.', photo_ids: ids.slice(0, 2) });
  await photos.createPair(t.scope, { job_id: job.id, before_photo_id: ids[0], after_photo_id: ids[1], title: 'Gutter repair comparison' });
  await photos.createPair(t.scope, { job_id: job.id, before_photo_id: ids[0], after_photo_id: ids[2], title: 'Outside report selection' });
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(20, 20);
  canvas.getContext('2d').fillRect(1, 1, 10, 10);
  await q('UPDATE field_photos SET thumb=? WHERE id=? AND workspace_id=? AND project_id=?', [canvas.toBuffer('image/jpeg'), ids[0], t.scope.workspaceId, t.pid]);
  const afterContext = canvas.getContext('2d');
  afterContext.fillStyle = 'green';
  afterContext.fillRect(0, 0, 20, 20);
  await q('UPDATE field_photos SET thumb=? WHERE id=? AND workspace_id=? AND project_id=?', [canvas.toBuffer('image/jpeg'), ids[1], t.scope.workspaceId, t.pid]);
  const f = await reports.finalizeReport(t.scope, { id: final.id });
  const r = await app.inject({ method: 'GET', url: `/r/${f.public_token}` });
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.headers['x-robots-tag'], /noindex/);
  assert.match(r.body, /Smith roof report/);
  assert.ok(r.body.includes('/r/' + f.public_token + '/report.pdf'));
  const pdf = await app.inject({ method: 'GET', url: '/r/' + f.public_token + '/report.pdf' });
  assert.equal(pdf.statusCode, 200);
  assert.match(pdf.headers['content-type'], /application\/pdf/);
  assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
  assert.ok(r.body.includes('Gutter repair comparison'));
  assert.ok(!r.body.includes('Outside report selection'));
  const { PDFDocument, PDFRawStream, PDFName } = await import('@cantoo/pdf-lib');
  const parsed = await PDFDocument.load(pdf.rawPayload);
  assert.equal(parsed.getTitle(), 'Smith roof report');
  assert.ok(parsed.context.enumerateIndirectObjects().some(([, obj]) =>
    obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype'))?.toString() === '/Image'), 'the selected photo is embedded');

  const { inflateSync } = await import('node:zlib');
  const painting = parsed.getPages().map(page => {
    const refs = page.node.Contents().asArray();
    return refs.map(ref => inflateSync(parsed.context.lookup(ref).getContents()).toString('latin1')).join(' ');
  }).join(' ');
  assert.equal((painting.match(/\sDo\b/g) || []).length, 4, 'both paired images appear together and again in report order');

  const staffPdf = await t.b.get('/api/v1/field/photo-reports/' + final.id + '/pdf?project=' + t.pid);
  assert.equal(staffPdf.statusCode, 200);
  const retried = await t.b.post('/api/v1/field/photo-reports/' + final.id + '/render?project=' + t.pid, {});
  assert.equal(retried.json().page_url, null);
  assert.ok(retried.json().pdf.endsWith('/pdf?project=' + t.pid));
  assert.equal((await app.inject({ url: '/r/' + '0'.repeat(32) + '/report.pdf' })).statusCode, 404);
  assert.ok(!r.body.includes('Maple Lane'), 'no street address');
  const thumbs = [...r.body.matchAll(/\/r\/[a-f0-9]{32}\/thumb\/(\d+)/g)].map(m => Number(m[1]));
  assert.deepEqual([...new Set(thumbs)].sort(), ids.slice(0, 2).sort());
  assert.equal((await app.inject({ method: 'GET', url: `/r/${f.public_token}?print=1` })).statusCode, 200);
  const j = await app.inject({ method: 'GET', url: `/r/${f.public_token}?format=json` });
  assert.equal(j.statusCode, 200);
  assert.equal(JSON.parse(j.body).title, 'Smith roof report');
  assert.equal((await app.inject({ method: 'GET', url: `/r/${f.public_token}/thumb/${ids[0]}` })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/r/${f.public_token}/thumb/${ids[2]}` })).statusCode, 404, 'photo outside the report');
  // MUST FAIL: a draft never has a public page, even if it somehow carries a token; a made-up token neither
  const fake = 'a'.repeat(32);
  await q('UPDATE field_photo_reports SET public_token_hash=? WHERE id=?', [crypto.createHash('sha256').update(fake).digest('hex'), draft.id]);
  assert.equal((await app.inject({ method: 'GET', url: `/r/${fake}` })).statusCode, 404, 'draft with a token is still not public');
  assert.equal((await app.inject({ method: 'GET', url: `/r/${'b'.repeat(32)}` })).statusCode, 404);
});

test('text snippets: create, edit, delete through the page and the store; tenant-scoped', async () => {
  const t = await tenant('a@example.com');
  const other = await tenant('b@example.com');
  const made = await t.b.post(`/field/snippets?project=${t.pid}`, { action: 'save-snippet', name: 'Cleanup', body: 'Site swept and magnet-checked.' });
  assert.ok(okish(made), made.body);
  const row = await one('SELECT * FROM field_text_snippets WHERE name=?', ['Cleanup']);
  assert.equal(row.body, 'Site swept and magnet-checked.');
  const page = await t.b.get(`/field/snippets?project=${t.pid}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Cleanup/);
  const edited = await t.b.post(`/field/snippets?project=${t.pid}`, { action: 'save-snippet', id: row.id, name: 'Cleanup', body: 'Swept.' });
  assert.ok(okish(edited), edited.body);
  assert.equal((await one('SELECT body FROM field_text_snippets WHERE id=?', [row.id])).body, 'Swept.');
  assert.equal((await reports.listSnippets(other.scope)).length, 0, 'another tenant sees none');
  await assert.rejects(() => reports.removeSnippet(other.scope, { id: row.id }), /not found/i);
  const gone = await t.b.post(`/field/snippets?project=${t.pid}`, { action: 'delete-snippet', id: row.id });
  assert.ok(okish(gone), gone.body);
  assert.equal((await q('SELECT id FROM field_text_snippets')).length, 0);
});

test('the final report Drive copy uses the opted-in job, and a lost upload response reuses its file ID', async () => {
  const { mirrorPhotoReport } = await import('../src/jobs/field_photo_report_mirror.js');
  const { setDriveMirror } = await import('../src/field/drive-gate.js');
  const t = await tenant('copy@example.com');
  const { job, ids } = await jobWithPhotos(t);
  await q('UPDATE field_jobs SET drive_folder_id=? WHERE id=? AND workspace_id=? AND project_id=?',
    ['fixture-job-folder', job.id, t.scope.workspaceId, t.pid]);
  const report = await reports.createReport(t.scope, { job_id: job.id, title: 'Repair photos', photo_ids: ids, status: 'final' });
  const payload = { workspace_id: t.scope.workspaceId, payload: { reportId: report.id, projectId: t.pid, revision: report.revision } };
  let uploads = 0;
  let reservations = 0;
  const deps = {
    tokenFor: async () => 'fixture',
    http: async (url, options = {}) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/generateIds')) {
        reservations++;
        return Response.json({ ids: ['fixture-report-file'] });
      }
      if (u.searchParams.has('q')) {
        assert.match(u.searchParams.get('q'), /'fixture-job-folder' in parents/);
        assert.match(u.searchParams.get('q'), /name = 'Reports'/);
        return Response.json({ files: [{ id: 'reports-folder' }] });
      }
      assert.equal(options.method, 'POST');
      assert.ok(options.body.includes(Buffer.from('"id":"fixture-report-file"')));
      assert.ok(options.body.includes(Buffer.from('"parents":["reports-folder"]')));
      assert.ok(options.body.includes(Buffer.from('%PDF-')));
      if (++uploads === 1) throw new Error('lost upload response');
      return Response.json({ error: { message: 'ID already exists' } }, { status: 409 });
    }
  };
  assert.equal((await mirrorPhotoReport(payload, deps)).result.skipped, 'no_enabled_final_report');
  assert.equal(reservations, 0);
  await setDriveMirror(t.scope, true);
  await reports.finalizeReport(t.scope, { id: report.id });
  const queued = await one('SELECT COUNT(*) AS n FROM jobs WHERE type=? AND workspace_id=?', [reports.REPORT_MIRROR_JOB, t.scope.workspaceId]);
  assert.equal(Number(queued.n), 1);
  await assert.rejects(mirrorPhotoReport(payload, deps), /lost upload response/);
  assert.equal((await mirrorPhotoReport(payload, deps)).result.drive_file_id, 'fixture-report-file');
  assert.equal((await mirrorPhotoReport(payload, deps)).result.drive_file_id, 'fixture-report-file');
  assert.equal(reservations, 1);
  assert.equal(uploads, 2);
  assert.equal((await reports.readReport(t.scope, report.id)).pdf_drive_id, 'fixture-report-file');
});
