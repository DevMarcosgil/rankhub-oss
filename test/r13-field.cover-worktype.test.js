// test/r13-field.cover-worktype.test.js — round 13 track 4: the job cover photo (JN #17) on the board card, the job
// header and the customer portal (only when the photo is already shared), and work types (Roofr #7): the project list
// on Organize, the job header picker, the board filter and the Report Builder column.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r13-cover-'));
process.env.FILE_STORAGE_DIR = STORE;
delete process.env.FILE_DRIVE_PARENT_ID;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const share = await import('../src/field/share.js');
const portal = await import('../src/field/portal.js');
const reports = await import('../src/field/reports.js');
const rb = await import('../src/field/report-builder.js');

let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

async function photo(t, jobId) {
  const r = await t.upload({ job_id: jobId, stage: 'before' });
  assert.ok([200, 201].includes(r.statusCode), r.body);
  return Number((await one('SELECT id FROM field_photos WHERE job_id=? ORDER BY id DESC LIMIT 1', [jobId])).id);
}

test('cover photo: set on the job header, shown on the board card and the header, on the portal only when shared', async () => {
  const t = await H.tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Cass Cover', address: '1 Fake St, Testville, KY' });
  const other = await t.must('board', { action: 'create', customer_name: 'Omar Other', address: '2 Fake St' });
  const p1 = await photo(t, job.id); const p2 = await photo(t, job.id); const px = await photo(t, other.id);

  // Another job's photo is refused; then a real cover is set (Job Log line).
  const bad = await t.act('job', { action: 'set-job-meta', job_id: job.id, cover_photo_id: px });
  assert.equal(bad.statusCode, 404);
  await t.must('job', { action: 'set-job-meta', job_id: job.id, cover_photo_id: p2 });
  assert.equal(Number((await one('SELECT cover_photo_id FROM field_jobs WHERE id=?', [job.id])).cover_photo_id), p2);
  assert.match((await one("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Cover photo%'", [job.id])).said, /Cover photo set/);

  const board = await t.read('board');
  assert.equal(board.extra.covers[job.id].photo_id, p2);
  assert.match(board.extra.covers[job.id].thumb_url, new RegExp(`/api/v1/field/photos/${p2}/thumb\\?project=${t.projectId}`));
  assert.equal(board.extra.covers[other.id], undefined);
  const boardHtml = await t.html(`/field/board?project=${t.projectId}`);
  assert.match(boardHtml, new RegExp(`class="r13-card-cover"[^>]*>\\s*<img src="/api/v1/field/photos/${p2}/thumb`));
  const jobPage = await t.read('job', `&job=${job.id}`);
  assert.equal(jobPage.extra.r13.cover.photo_id, p2);
  assert.equal(jobPage.extra.r13.photos.length, 2);
  const jobHtml = await t.html(`/field/job?project=${t.projectId}&job=${job.id}`);
  assert.match(jobHtml, /<img class="r13-cover" src="\/api\/v1\/field\/photos\/\d+\/thumb/);
  assert.match(jobHtml, /name="action" value="set-job-meta"/);

  // Portal: p2 is the cover but only p1 is shared -> no cover; share p2 too -> cover.
  const link = await t.must('job', { action: 'portal-create', job_id: job.id });
  const live = await portal.readPortalLink(link.token);
  await share.createShareLink(t.scope, { kind: 'gallery', job_id: job.id, photo_ids: [p1] });
  assert.equal((await portal.portalView(live)).cover, null, 'an unshared cover stays off the public page');
  await share.createShareLink(t.scope, { kind: 'gallery', job_id: job.id, photo_ids: [p2] });
  const view = await portal.portalView(live);
  assert.deepEqual(view.cover, { id: p2, thumb_url: `/share/portal/${link.token}/thumb/${p2}` });
  const pub = await app.inject({ method: 'GET', url: `/share/portal/${link.token}` });
  assert.equal(pub.statusCode, 200);
  assert.match(pub.body, new RegExp(`class="panel portal-cover"><img src="/share/portal/${link.token}/thumb/${p2}"`));
  // A trashed cover photo drops off everywhere.
  await q('UPDATE field_photos SET deleted_at=NOW() WHERE id=?', [p2]);
  assert.equal((await t.read('board')).extra.covers[job.id], undefined);
  // Clearing.
  await t.must('job', { action: 'set-job-meta', job_id: job.id, cover_photo_id: '' });
  assert.equal((await one('SELECT cover_photo_id FROM field_jobs WHERE id=?', [job.id])).cover_photo_id, null);
  // A crew without jobs.edit cannot change it.
  const crew = await H.withRole(t, 'crew@example.com', ['jobs.view']);
  assert.equal((await crew.act('job', { action: 'set-job-meta', job_id: job.id, cover_photo_id: p1 })).statusCode, 403);
});

test('work types: project list, job header picker, board filter, Report Builder column', async () => {
  const t = await H.tenant();
  await t.must('organize', { action: 'create-work-type', name: 'Gutters' });
  await t.must('organize', { action: 'create-work-type', name: 'Roof maintenance' });
  assert.equal((await t.act('organize', { action: 'create-work-type', name: 'gutters' })).statusCode, 409, 'no duplicate (case-insensitive)');
  const org = await t.read('organize');
  assert.deepEqual(org.extra.r13.work_types.map(w => w.name), ['Gutters', 'Roof maintenance']);
  const a = await t.must('board', { action: 'create', customer_name: 'Gil Gutter', address: '3 Fake St' });
  const b = await t.must('board', { action: 'create', customer_name: 'Mo Maint', address: '4 Fake St' });
  const c = await t.must('board', { action: 'create', customer_name: 'Nell None', address: '5 Fake St' });
  await t.must('job', { action: 'set-job-meta', job_id: a.id, work_type: 'gutters' }); // matched case-insensitively, stored as listed
  await t.must('job', { action: 'set-job-meta', job_id: b.id, work_type: 'Roof maintenance' });
  assert.equal((await one('SELECT work_type FROM field_jobs WHERE id=?', [a.id])).work_type, 'Gutters');
  const refused = await t.act('job', { action: 'set-job-meta', job_id: c.id, work_type: 'Painting' });
  assert.equal(refused.statusCode, 400);
  assert.match(refused.json().error, /not on this project's list/);

  // Board filter.
  const all = await t.read('board');
  assert.deepEqual(all.extra.work_types, ['Gutters', 'Roof maintenance']);
  const g = await t.read('board', '&work_type=Gutters');
  assert.deepEqual(g.extra.jobs.map(j => j.id), [a.id]);
  assert.equal(g.extra.filters.work_type, 'Gutters');
  const none = await t.read('board', '&work_type=(none)');
  assert.deepEqual(none.extra.jobs.map(j => j.id), [c.id]);
  const html = await t.html(`/field/board?project=${t.projectId}&work_type=Gutters`);
  assert.match(html, /<select name="work_type"><option value="">Any<\/option>/);
  assert.match(html, /<span class="chip" title="Work type">Gutters<\/span>/);

  // Report Builder column + filter.
  const c13 = await reports.caps(t.scope);
  const def = rb.normalizeDefinition({ record_type: 'jobs', columns: ['job_code', 'work_type'], filters: [{ field: 'work_type', op: 'eq', value: 'Roof maintenance' }] }, c13);
  const out = await reports.runReport(t.scope, def, {});
  assert.deepEqual(out.rows.map(r => r.work_type), ['Roof maintenance']);
  assert.ok(out.columns.some(col => col.key === 'work_type' && col.label === 'Work type'));

  // Archiving keeps the value on the job; restore brings the type back.
  const gut = org.extra.r13.work_types.find(w => w.name === 'Gutters');
  await t.must('organize', { action: 'archive-work-type', work_type_id: gut.id });
  assert.equal((await one('SELECT work_type FROM field_jobs WHERE id=?', [a.id])).work_type, 'Gutters');
  assert.deepEqual((await t.read('organize')).extra.r13.work_types.map(w => w.name), ['Roof maintenance']);
  await t.must('organize', { action: 'restore-work-type', work_type_id: gut.id });
  // jobs.edit needed (Organize).
  const viewer = await H.withRole(t, 'viewer@example.com', ['jobs.view']);
  assert.equal((await viewer.act('organize', { action: 'create-work-type', name: 'Siding' })).statusCode, 403);
  // r13 review: the whole Organize page (work-type buttons included) is closed to a login without jobs.edit.
  const ownerHtml = await t.html(`/field/organize?project=${t.projectId}`);
  assert.match(ownerHtml, /value="create-work-type"/); assert.match(ownerHtml, /value="archive-work-type"/);
  const viewerPage = await viewer.b.get(`/field/organize?project=${t.projectId}`);
  assert.doesNotMatch(viewerPage.body, /value="(create|archive|restore)-work-type"/, 'no work-type buttons without jobs.edit');
});
