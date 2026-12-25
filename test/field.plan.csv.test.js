// test/field.plan.csv.test.js - plan takeoff exits and entries (Task 9): the Measure-this-plan form on PDF document rows and its
// redirect, the Measurements list row for a plan measure, the plan CSV, and the rotated-sheet pixel <-> point round trip.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-plan-csv-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const documents = await import('../src/field/documents.js');
const P = await import('../src/field/plan.js');
const { runPlanRaster } = await import('../src/jobs/plan-raster.js');
const { pxToPt, ptToPx } = await import('../public/field-plan-coords.js');

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));
const ROT = fs.readFileSync(new URL('./fixtures/plan/rotated.pdf', import.meta.url));
const VP = 'abcdefghijklmnop';
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, pdf = TWO) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Csv Job' });
  const up = await documents.uploadDocument(scope, { job_id: job.id, file: { upload: true, filename: 'plans.pdf', mimetype: 'application/pdf', buffer: pdf } });
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, projectId: p.insertId, scope, job, document_id: up.ids[0], b };
}
const mk = (type, vertices_pt, extra = {}) => ({ type, subject: 'Roof', label: '', color: '#2563eb', vertices_pt, ...extra });
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `expected ${b} +/- ${tol}, got ${a}`);
const curRev = async id => Number((await q('SELECT revision FROM field_measures WHERE id=?', [id]))[0].revision);

async function saved(t) {
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id: t.document_id });
  const st = await P.planStatus(t.scope, { measure_id: o.measure_id });
  const p1 = st.pages[0].id;
  await P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: p1, method: 'pdf', viewport_id: VP });
  const rev = (await P.planStatus(t.scope, { measure_id: o.measure_id })).revision;
  await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: p1, revision: rev, markups: [
    mk('length', [[0, 0], [72, 0]], { label: 'Ridge' }),
    mk('area', [[0, 0], [72, 0], [72, 72], [0, 72]], { subject: 'Deck' }),
    mk('count', [[10, 10], [20, 20], [30, 30]], { subject: 'Vents', color: '#ff0000' }),
  ] });
  return o.measure_id;
}

test('GET /field/measure/:id.csv on a plan measure: header + one row per live markup', async () => {
  const t = await tenant('c1@example.com');
  const id = await saved(t);
  const r = await t.b.get(`/field/measure/${id}.csv?project=${t.projectId}`);
  assert.equal(r.statusCode, 200, r.body);
  const lines = r.body.trim().split('\n');
  assert.equal(lines[0], 'page,subject,label,type,value,unit,color');
  assert.equal(lines.length, 4);
  assert.equal(lines[1], '1,Roof,Ridge,length,20,ft,#2563eb');
  assert.equal(lines[2], '1,Deck,,area,400,sqft,#2563eb');
  assert.equal(lines[3], '1,Vents,,count,3,count,#ff0000');
});

test('plan CSV leaves out a deleted markup and guards a formula label', async () => {
  const t = await tenant('c2@example.com');
  const id = await saved(t);
  const st = await P.planStatus(t.scope, { measure_id: id });
  const live = await P.listPlanMarkups(t.scope, { measure_id: id });
  await P.savePageMarkups(t.scope, { measure_id: id, page_id: st.pages[0].id, revision: st.revision, markups: [{ ...live.markups[0], label: '=1+1' }] });
  const lines = (await t.b.get(`/field/measure/${id}.csv?project=${t.projectId}`)).body.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^1,Roof,'=1\+1,length,20,ft,/);
});

test('a fresh plan (no markups yet) lists its sheet count, never 0 pages', async () => {
  const t = await tenant('c3b@example.com');
  await P.openPlan(t.scope, { job_id: t.job.id, document_id: t.document_id });
  const r = await t.b.get(`/field/measure?project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /plan takeoff from PDF, 2 sheets/);
  assert.doesNotMatch(r.body, /0 pages/);
});

test('the Measurements list shows a plan row as a PDF takeoff with a plan link and no roof report PDF', async () => {
  const t = await tenant('c3@example.com');
  const id = await saved(t);
  const r = await t.b.get(`/field/measure?project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /plan takeoff from PDF, 2 sheets/, 'the sheet count comes from field_plan_pages (2), not the sheets with markups (1)');
  assert.match(r.body, /20 ft/); assert.match(r.body, /400 sqft/); assert.match(r.body, /3 count/);
  assert.ok(r.body.includes(`href="/field/plan?measure=${id}&amp;project=${t.projectId}"`) || r.body.includes(`href="/field/plan?measure=${id}&project=${t.projectId}"`), 'row links to the plan page');
  assert.ok(!r.body.includes(`/field/measure/${id}.pdf`), 'no roof report PDF link for a plan');
  assert.ok(!/>Preview</.test(r.body), 'no Preview link for a plan row');
});

test('the Documents tab shows Measure this plan on a PDF row and the POST redirects to the plan page', async () => {
  const t = await tenant('c4@example.com');
  const tab = await t.b.get(`/field/job?project=${t.projectId}&job=${t.job.id}&tab=documents`);
  assert.equal(tab.statusCode, 200);
  assert.match(tab.body, /Measure this plan/);
  assert.match(tab.body, /action="\/field\/plan"/);
  const r = await t.b.post(`/field/plan?project=${t.projectId}`, { action: 'plan-open', job_id: t.job.id, document_id: t.document_id, project: t.projectId });
  assert.ok([302, 303].includes(r.statusCode), `${r.statusCode} ${r.body}`);
  const mid = (await q("SELECT id FROM field_measures WHERE source='plan'"))[0].id;
  assert.equal(r.headers.location, `/field/plan?measure=${mid}&project=${t.projectId}`);
  const j = await t.b.post(`/field/plan?format=json&project=${t.projectId}`, { action: 'plan-open', job_id: t.job.id, document_id: t.document_id });
  assert.equal(j.statusCode, 200); assert.equal(j.json().measure_id, mid);
});

test('rotated sheet round trip: raster corners map to the CropBox corners and px [0,0] comes back', async () => {
  const t = await tenant('c5@example.com', ROT);
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id: t.document_id });
  const done = await runPlanRaster({ id: 1, type: 'field/plan-raster', payload: { measure_id: o.measure_id, workspace_id: t.workspaceId, project_id: t.projectId, key: `plan-raster:${o.measure_id}` } });
  assert.equal(done.done, true);
  const [p] = await q('SELECT * FROM field_plan_pages WHERE measure_id=? ORDER BY page_no', [o.measure_id]);
  assert.equal(p.status, 'ready', p.error);
  const page = { crop_box: typeof p.crop_box === 'string' ? JSON.parse(p.crop_box) : p.crop_box, rotation: Number(p.rotation), raster_px_per_pt: Number(p.raster_px_per_pt) };
  // /Rotate 90 turns the sheet clockwise: the displayed top-left is the unrotated lower-left, so px [0,0] is the CropBox origin [100,100]
  // and the displayed top-right (px [w,0]) is the unrotated top-left [100,2500]. The brief's "[0,0] -> [100,2500]" reads the wrong corner.
  const origin = (v) => [v[0] + page.crop_box[0], v[1] + page.crop_box[1]];
  const pt = pxToPt([0, 0], page);
  near(origin(pt)[0], 100, 1); near(origin(pt)[1], 100, 1);
  const w = Math.round((page.crop_box[3] - page.crop_box[1]) * page.raster_px_per_pt);
  const top = origin(pxToPt([w, 0], page));
  near(top[0], 100, 1); near(top[1], 2500, 1);
  const back = ptToPx(pt, page);
  near(back[0], 0, 0.01); near(back[1], 0, 0.01);
});

test('the roof editor never shows a plan measure: explicit id and a plan-only job redirect, a job with a roof measure defaults to it', async () => {
  const t = await tenant('c6@example.com');
  const id = await saved(t);
  const to = `/field/plan?measure=${id}&project=${t.projectId}`;
  const byJob = await t.b.get(`/field/measure?project=${t.projectId}&job=${t.job.id}`);
  assert.ok([302, 303].includes(byJob.statusCode), `${byJob.statusCode}`); assert.equal(byJob.headers.location, to);
  const explicit = await t.b.get(`/field/measure?project=${t.projectId}&job=${t.job.id}&measure=${id}`);
  assert.ok([302, 303].includes(explicit.statusCode)); assert.equal(explicit.headers.location, to);
  const M = await import('../src/field/measure.js');
  const roof = await M.createMeasure(t.scope, { job_id: t.job.id });
  const page = await t.b.get(`/field/measure?project=${t.projectId}&job=${t.job.id}`);
  assert.equal(page.statusCode, 200, 'the default is the newest roof measure, not the plan');
  assert.match(page.body, new RegExp(`Measure #${roof.id}`));
  assert.ok(page.body.includes(`/field/plan?measure=${id}`), 'the plan pill links to the plan page');
  assert.match(page.body, /plan takeoff from PDF/);
});
