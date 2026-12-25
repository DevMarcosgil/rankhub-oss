// Plan marks (text, callout, line, arrow, rectangle, ellipse, pen, highlighter, photo).
// annotations-save stores them on the sketch and does not recompute areas or totals. A photo must be an image
// already filed on the same job. The Sketch tab exposes the same tools, and delete is a second click, never confirm().
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-ann-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { createKey } = await import('../src/api/keys.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

async function tenant(email) {
  const t = await H.tenant(email);
  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  t.call = async (name, args = {}) => {
    const c = toRestCall(name, { ...args, project: t.projectId });
    if (c.local) return { status: 200, local: c.local, json: () => JSON.parse(c.local.content[0].text) };
    const r = await app.inject({ method: c.method, url: c.path, payload: c.body, headers: { authorization: `Bearer ${key}` } });
    return { status: r.statusCode, body: r.body, json: () => JSON.parse(r.body) };
  };
  return t;
}
const MARKS = [
  { id: 't1', kind: 'text', x: 1, y: 1, w: 4, h: 2, text: 'Ridge note', color: '#112233', stroke_px: 2, font_px: 14, bold: true },
  { id: 'c1', kind: 'callout', x: 6, y: 1, w: 5, h: 2, leader_x: 4, leader_y: 4, text: 'See this', font_px: 12 },
  { id: 'ln', kind: 'line', x: 0, y: 8, x2: 10, y2: 8 },
  { id: 'ar', kind: 'arrow', x: 0, y: 10, x2: 6, y2: 12 },
  { id: 'rc', kind: 'rect', x: 12, y: 1, w: 4, h: 3, fill: '#eeeeee' },
  { id: 'el', kind: 'ellipse', x: 18, y: 1, w: 4, h: 3 },
  { id: 'pn', kind: 'pen', points: [[0, 14], [1, 14], [2, 15]] },
  { id: 'hl', kind: 'highlighter', points: [[0, 16], [3, 16]], color: '#fde047' },
];
async function file(t, jobId, mime) {
  const sha = `${jobId}${mime}`.replace(/[^a-z0-9]/gi, '').padEnd(64, 'a').slice(0, 64);
  const r = await q('INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key) VALUES (?,?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, jobId, 'plan-photo', mime, 8, sha, `test/${sha}`]);
  return Number(r.insertId);
}
const totalsOf = async (id) => one('SELECT totals, revision FROM field_estimates WHERE id=?', [id]);

test('annotations-save stores every mark, leaves totals alone, and refuses a bad mark, a stale revision and a locked estimate', async () => {
  const t = await tenant('ann-1@example.com');
  const f = await seedRoofr(t);
  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Marks', kind: 'structure' });
  assert.equal(made.status, 200, made.body?.slice?.(0, 200));
  const e = made.json().result;
  const before = await totalsOf(e.id);
  const refused = await t.call('field_estimate_annotations_save', { id: e.id, revision: e.revision, kind: 'floor', annotations: MARKS });
  assert.equal(refused.json().error, 'confirm_required');
  const saved = await t.call('field_estimate_annotations_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', annotations: MARKS });
  assert.equal(saved.status, 200, saved.body.slice(0, 400));
  const out = saved.json().result;
  assert.deepEqual(out.sketch.data.annotations.map((a) => a.kind), ['text', 'callout', 'line', 'arrow', 'rect', 'ellipse', 'pen', 'highlighter']);
  assert.equal(out.sketch.data.annotations[0].text, 'Ridge note');
  assert.equal(out.sketch.data.annotations[0].bold, true);
  assert.equal(out.sketch.data.markups.length, 0, 'marks do not become rooms');
  const after = await totalsOf(e.id);
  assert.equal(JSON.stringify(after.totals), JSON.stringify(before.totals));
  assert.equal(Number(after.revision), Number(before.revision) + 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_estimate_areas WHERE estimate_id=?', [e.id])).n), 0);
  const read = await t.call('field_estimate', { id: e.id, kind: 'floor' });
  assert.equal(read.json().extra.sketch.data.annotations.length, 8);
  const bad = await t.call('field_estimate_annotations_save', { confirm: true, id: e.id, revision: out.revision, kind: 'floor', annotations: [{ id: 'x', kind: 'cloud' }] });
  assert.equal(bad.status, 400);
  const stale = await t.call('field_estimate_annotations_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', annotations: [] });
  assert.equal(stale.status, 409);
  await t.call('field_estimate_lock', { confirm: true, id: e.id, revision: out.revision });
  const locked = await t.call('field_estimate_annotations_save', { confirm: true, id: e.id, revision: out.revision + 1, kind: 'floor', annotations: [] });
  assert.equal(locked.status, 409);
});

test('a photo mark must be an image on this job; a later sketch save keeps marks unless the list is sent', async () => {
  const t = await tenant('ann-2@example.com');
  const f = await seedRoofr(t);
  const other = await t.must('board', { action: 'create', customer_name: 'Sam Sample', customer_email: 'sam@example.com', address: '1 Sample St' });
  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Photos', kind: 'structure' });
  const e = made.json().result;
  const image = await file(t, f.job.id, 'image/png');
  const pdf = await file(t, f.job.id, 'application/pdf');
  const foreign = await file(t, other.id, 'image/png');
  const photo = { id: 'ph', kind: 'photo', x: 2, y: 2, w: 10, h: 6, doc_id: image };
  const okSave = await t.call('field_estimate_annotations_save', { confirm: true, id: e.id, revision: e.revision, kind: 'roof', annotations: [photo] });
  assert.equal(okSave.status, 200, okSave.body.slice(0, 300));
  assert.equal(okSave.json().result.sketch.data.annotations[0].doc_id, image);
  let rev = okSave.json().result.revision;
  for (const docId of [pdf, foreign, 999999]) {
    const r = await t.call('field_estimate_annotations_save', { confirm: true, id: e.id, revision: rev, kind: 'roof', annotations: [{ ...photo, doc_id: docId }] });
    assert.equal(r.status, 400, `doc ${docId}: ${r.body.slice(0, 200)}`);
  }
  const room = { id: 'r1', type: 'area', vertices_pt: [[0, 0], [12, 0], [12, 10], [0, 10]], appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'room', name: 'Kitchen', ceiling_ft: 8, ceiling_type: 'flat' } } };
  const floor = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: rev, kind: 'floor', data: { markups: [room] } });
  assert.equal(floor.status, 200, floor.body.slice(0, 300));
  assert.equal(floor.json().result.areas[0].quantities.Floor, 120);
  assert.equal(floor.json().result.areas[0].quantities.Walls, 352);
  const savedRoom = floor.json().result.sketch.data.markups[0];
  rev = floor.json().result.revision;
  const marks = await t.call('field_estimate_annotations_save', { confirm: true, id: e.id, revision: rev, kind: 'floor', annotations: MARKS });
  assert.equal(marks.status, 200, marks.body.slice(0, 300));
  rev = marks.json().result.revision;
  const totals = JSON.stringify((await totalsOf(e.id)).totals);
  const again = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: rev, kind: 'floor', data: { markups: [savedRoom] } });
  assert.equal(again.status, 200, again.body.slice(0, 300));
  assert.equal(again.json().result.sketch.data.annotations.length, 8, 'omitting the list keeps the marks');
  assert.equal(again.json().result.areas[0].quantities.Walls, 352);
  assert.equal(JSON.stringify((await totalsOf(e.id)).totals), totals);
  rev = again.json().result.revision;
  const cleared = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: rev, kind: 'floor', data: { markups: [savedRoom], annotations: [] } });
  assert.equal(cleared.status, 200, cleared.body.slice(0, 200));
  assert.deepEqual(cleared.json().result.sketch.data.annotations, []);
  assert.equal(cleared.json().result.areas[0].quantities.Floor, 120);
});

test('another workspace cannot save marks on this estimate', async () => {
  const a = await tenant('ann-3a@example.com');
  const f = await seedRoofr(a);
  const made = await a.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Private', kind: 'structure' });
  const e = made.json().result;
  const b = await tenant('ann-3b@example.com');
  const r = await b.call('field_estimate_annotations_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', annotations: [] });
  assert.equal(r.status, 404);
});

test('the Sketch tab shows the ink tools, and delete is a second click rather than confirm()', async () => {
  const t = await tenant('ann-4@example.com');
  const f = await seedRoofr(t);
  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Page', kind: 'structure' });
  const id = made.json().result.id;
  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&tab=sketch`);
  const sketch = html.slice(html.indexOf('id="sketch"'), html.indexOf('id="sk-data"'));
  for (const ink of ['select', 'text', 'callout', 'line', 'arrow', 'rect', 'ellipse', 'pen', 'highlighter', 'eraser', 'lasso']) {
    assert.ok(sketch.includes(`data-sk-ink="${ink}"`), ink);
  }
  for (const control of ['sk-ink', 'sk-ink-save', 'sk-ink-delete', 'sk-ink-clear', 'sk-ink-color', 'sk-ink-photo', 'sk-tabbtn-ink']) {
    assert.ok(sketch.includes(`id="${control}"`), control);
  }
  assert.ok(!sketch.includes('confirm('), 'the sketch tab does not use confirm()');
  const src = fs.readFileSync(new URL('../public/field-estimate-sketch.js', import.meta.url), 'utf8');
  assert.match(src, /Click again to delete the mark/);
  assert.match(src, /Click again to clear the marks/);
  assert.match(src, /annotations-save/);
  assert.doesNotMatch(src, /confirm\(/);
  const roof = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&tab=sketch&kind=roof`);
  assert.ok(roof.includes('data-sk-ink="pen"'), 'the roof plan has the same ink tools');
});

const storedAnnotations = async (estimateId) => {
  const row = await one("SELECT data FROM field_estimate_sketches WHERE estimate_id=? AND kind='floor'", [estimateId]);
  return row ? JSON.parse(typeof row.data === 'string' ? row.data : JSON.stringify(row.data)) : null;
};

test('a viewer login and a read-only key are both refused with 403 and nothing is saved', async () => {
  const t = await tenant('ann-5@example.com');
  const f = await seedRoofr(t);
  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Guarded', kind: 'structure' });
  const e = made.json().result;
  const input = { confirm: true, id: e.id, revision: e.revision, kind: 'floor', annotations: MARKS };
  const viewer = await H.withRole(t, 'ann-5-viewer@example.com', ['jobs.view', 'money.view'], 'Vic Viewer');
  // the viewer's browser session, pressing the page button
  const page = await viewer.b.post(`/field/estimate?project=${t.projectId}&action=annotations-save`, { id: e.id, revision: e.revision, kind: 'floor', annotations: JSON.stringify(MARKS) });
  assert.equal(page.statusCode, 403, page.body.slice(0, 300));
  // the viewer's own key, even with every scope: the role caps it
  const viewerKey = await createKey({ workspaceId: t.workspaceId, userId: viewer.userId, name: 'viewer key', scopes: ['read', 'run', 'write', 'publish'], expiresDays: 30 });
  const asKey = async (raw) => {
    const c = toRestCall('field_estimate_annotations_save', { ...input, project: t.projectId });
    return app.inject({ method: c.method, url: c.path, payload: c.body, headers: { authorization: `Bearer ${raw}` } });
  };
  const byViewerKey = await asKey(viewerKey.raw);
  assert.equal(byViewerKey.statusCode, 403, byViewerKey.body.slice(0, 300));
  // the owner's key with only the read scope: no write permission
  const readKey = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read only', scopes: ['read'], expiresDays: 30 });
  const byReadKey = await asKey(readKey.raw);
  assert.equal(byReadKey.statusCode, 403, byReadKey.body.slice(0, 300));
  assert.equal(JSON.parse(byReadKey.body).error, 'permission_denied');
  assert.equal(await storedAnnotations(e.id), null, 'no sketch row was written');
  assert.equal(Number((await totalsOf(e.id)).revision), Number(e.revision), 'the estimate revision did not move');
  const owner = await t.call('field_estimate_annotations_save', input);
  assert.equal(owner.status, 200, 'the owner key still saves');
});

test('an empty list adds no annotations key to a sketch that has none, and keeps one that exists', async () => {
  const t = await tenant('ann-6@example.com');
  const f = await seedRoofr(t);
  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Empty', kind: 'structure' });
  const e = made.json().result;
  const room = { id: 'r1', type: 'area', vertices_pt: [[0, 0], [12, 0], [12, 10], [0, 10]], appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'room', name: 'Den', ceiling_ft: 8, ceiling_type: 'flat' } } };
  const floor = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', data: { markups: [room], annotations: [] } });
  assert.equal(floor.status, 200, floor.body.slice(0, 300));
  assert.ok(!('annotations' in floor.json().result.sketch.data), 'sketch-save with no marks does not add the key');
  assert.ok(!('annotations' in (await storedAnnotations(e.id))), 'and the stored sketch has none');
  let rev = floor.json().result.revision;
  const none = await t.call('field_estimate_annotations_save', { confirm: true, id: e.id, revision: rev, kind: 'floor', annotations: [] });
  assert.equal(none.status, 200, none.body.slice(0, 300));
  assert.ok(!('annotations' in (await storedAnnotations(e.id))), 'annotations-save with an empty list does not add the key');
  rev = none.json().result.revision;
  const marks = await t.call('field_estimate_annotations_save', { confirm: true, id: e.id, revision: rev, kind: 'floor', annotations: MARKS });
  assert.equal(marks.status, 200, marks.body.slice(0, 300));
  rev = marks.json().result.revision;
  const clear = await t.call('field_estimate_annotations_save', { confirm: true, id: e.id, revision: rev, kind: 'floor', annotations: [] });
  assert.equal(clear.status, 200, clear.body.slice(0, 300));
  assert.deepEqual((await storedAnnotations(e.id)).annotations, [], 'clearing marks that were stored leaves an empty list');
});
