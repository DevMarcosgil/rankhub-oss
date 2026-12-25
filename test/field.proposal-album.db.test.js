// test/field.proposal-album.db.test.js — Roofr L3 (RX-w8-08 / RX-w3-26 photo album) against the database: only photos of the proposal's own job can be
// picked (another job, an unfiled photo and another workspace's photo are refused), the images-per-page layout is saved on a proposal and
// inherited from a template, the album shows on the customer page and its images are served from the customer's own link only.
// Needs TEST_DATABASE_URL (CI has MySQL); the pure parts are in test/field.proposal-album.pure.test.js and ...render.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-prop-album-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const templates = await import('../src/field/templates.js');
const S = await import('../src/field/proposal-sections.js');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const JPEG_1PX = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxD/2Q==', 'base64');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool) => `/field/${tool}?format=json&project=${projectId}`;
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, must };
}
async function draft(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  return proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
}
const photoOn = async (t, jobId, caption = '') => (await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, thumb, caption) VALUES (?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, jobId, crypto.randomUUID(), 'damage', JPEG_1PX, caption])).insertId;
const rev = async (a, id) => (await proposals.readProposal(a.scope, id)).revision;

test('RX-w8-08: a photo picked for the proposal must be a live photo of its own job: another job, an unfiled photo and another workspace are refused', async () => {
  const a = await tenant('album-a@example.com'); const f = await seedRoofr(a);
  const other = await a.must('board', { action: 'create', customer_name: 'Lee Other', customer_email: 'lee@example.com', address: '9 Other St, Richmond KY' });
  const b = await tenant('album-b@example.com'); const fb = await seedRoofr(b);
  const mine = await photoOn(a, f.job.id, 'Ridge'); const mine2 = await photoOn(a, f.job.id);
  const onOtherJob = await photoOn(a, other.id); const unfiled = await photoOn(a, null); const theirs = await photoOn(b, fb.job.id);
  const made = await draft(a, f);
  const save = async (extra) => proposals.updateProposal(a.scope, { id: made.id, revision: await rev(a, made.id), ...extra });
  await assert.rejects(() => save({ photo_ids: `${mine},${onOtherJob}` }), new RegExp(`Photo ${onOtherJob} is not a photo of this job`));
  await assert.rejects(() => save({ photo_ids: `${unfiled}` }), /is not a photo of this job/);
  await assert.rejects(() => save({ photo_ids: `${theirs}` }), /is not a photo of this job/);
  await assert.rejects(() => save({ cover_photo_id: String(theirs) }), /is not a photo of this job/);
  await assert.rejects(() => save({ cover_photo_id: String(onOtherJob) }), /is not a photo of this job/);
  assert.deepEqual((await proposals.readProposal(a.scope, made.id)).photo_ids, [], 'a refused save changed nothing');
  await save({ photo_ids: `${mine},${mine2}`, cover_photo_id: String(mine) });
  assert.deepEqual((await proposals.readProposal(a.scope, made.id)).photo_ids, [mine, mine2]);
  await q('UPDATE field_photos SET deleted_at=NOW() WHERE id=?', [mine2]);
  await save({ intro: 'Edited after a photo left the job.' }); // photos already on the proposal never block saving the rest
  await save({ photo_ids: `${mine},${mine2}`, cover_photo_id: String(mine) }); // ids already on the proposal are not asked again
});

test('RX-w8-08: the layout is saved on the proposal, refused when it is not 1, 2, 4 or 6, and a template default reaches the proposals made from it', async () => {
  const a = await tenant('album-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  assert.equal(S.planOf((await proposals.readProposal(a.scope, made.id)).sections).photoPerPage, null, 'classic until chosen');
  await a.must('proposal', { action: 'save-layout', id: made.id, revision: await rev(a, made.id), op: 'layout', section_id: 'photos', per_page: '2' });
  assert.equal(S.planOf((await proposals.readProposal(a.scope, made.id)).sections).photoPerPage, 2);
  const bad = await a.b.post(`/field/proposal?format=json&project=${a.projectId}`, { action: 'save-layout', id: made.id, revision: await rev(a, made.id), op: 'layout', section_id: 'photos', per_page: '5' });
  assert.notEqual(bad.statusCode, 200, 'five images a page is refused'); assert.equal(S.planOf((await proposals.readProposal(a.scope, made.id)).sections).photoPerPage, 2);
  const tpl = await one('SELECT revision FROM field_templates WHERE id=? AND workspace_id=? AND project_id=?', [f.template_id, a.workspaceId, a.projectId]);
  await templates.saveTemplateLayout(a.scope, { template_id: f.template_id, revision: Number(tpl.revision), op: 'layout', section_id: 'photos', per_page: '6' });
  const fromTemplate = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  assert.equal(S.planOf((await proposals.readProposal(a.scope, fromTemplate.id)).sections).photoPerPage, 6, 'the template default is copied');
  assert.equal(S.planOf((await proposals.readProposal(a.scope, made.id)).sections).photoPerPage, 2, 'a proposal already made keeps its own');
});

test('RX-w8-08: the customer page shows the album with its images, served from the customer link only; the classic layout serves none; a stranger and another workspace get nothing', async () => {
  const a = await tenant('album-a@example.com'); const f = await seedRoofr(a);
  const p1 = await photoOn(a, f.job.id, 'Ridge'); const p2 = await photoOn(a, f.job.id, 'Valley'); const p3 = await photoOn(a, f.job.id);
  await q('UPDATE field_photos SET annotated_thumb=? WHERE id=?', [JPEG_1PX, p2]);
  const made = await draft(a, f);
  await proposals.updateProposal(a.scope, { id: made.id, revision: await rev(a, made.id), photo_ids: `${p1},${p2},${p3}`, cover_photo_id: String(p1) });
  await a.must('proposal', { action: 'save-layout', id: made.id, revision: await rev(a, made.id), op: 'layout', section_id: 'photos', per_page: '2' });
  const preview = await a.b.get(`/field/proposal/${made.id}/photo/1?project=${a.projectId}`);
  assert.equal(preview.statusCode, 200, 'staff see the images in the preview of a draft');
  assert.match(String(preview.headers['content-type']), /image\/jpeg/);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: await rev(a, made.id) });
  const stranger = createBrowser(app);
  const body = (await stranger.get(sent.public_path)).body;
  assert.equal((body.match(/class="album album-2"/g) || []).length, 2, 'three images at two a page: two groups');
  assert.ok(body.includes(`<img src="${sent.public_path}/photo/1"`) && body.includes(`${sent.public_path}/photo/3`));
  assert.match(body, /Valley \(with markup\)|\(with markup\)/, 'the photo with markup is shown marked up');
  const img = await stranger.get(`${sent.public_path}/photo/2`);
  assert.equal(img.statusCode, 200); assert.match(String(img.headers['content-type']), /image\/jpeg/);
  assert.equal((await stranger.get(`${sent.public_path}/photo/4`)).statusCode, 404, 'only the photos of this proposal');
  assert.equal((await stranger.get(`${sent.public_path}/photo/0`)).statusCode, 404);
  assert.equal((await stranger.get(`/p/${'0'.repeat(32)}/photo/1`)).statusCode, 404, 'a link that is not a proposal');
  assert.notEqual((await stranger.get(`/field/proposal/${made.id}/photo/1?project=${a.projectId}`)).statusCode, 200, 'the staff path needs a session');
  const b = await tenant('album-b@example.com');
  assert.equal((await b.b.get(`/field/proposal/${made.id}/photo/1?project=${b.projectId}`)).statusCode, 404, 'another workspace cannot read it');
  // The classic layout shows no images on the page and serves none.
  const q2 = await draft(a, f);
  await proposals.updateProposal(a.scope, { id: q2.id, revision: await rev(a, q2.id), photo_ids: `${p1}` });
  const sent2 = await proposals.sendProposal(a.scope, { id: q2.id, revision: await rev(a, q2.id) });
  assert.ok(!(await stranger.get(sent2.public_path)).body.includes('<figure>'));
  assert.equal((await stranger.get(`${sent2.public_path}/photo/1`)).statusCode, 404);
});
