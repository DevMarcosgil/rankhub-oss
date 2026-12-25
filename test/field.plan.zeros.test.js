// test/field.plan.zeros.test.js - the zeros path (Task 10): a plan takeoff is a field_measures row (source 'plan') with every roof
// total at 0. Every reader a plan measure can reach must stay clean: no NaN, no "0 squares" summary, no plan id in the proposal
// measure picker, no roof PDF, and the proposal / order / estimate writers refuse it with a 400. GATE_SOURCES stays as it is.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-plan-zeros-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const documents = await import('../src/field/documents.js');
const P = await import('../src/field/plan.js');
const proposals = await import('../src/field/proposals.js');
const orders = await import('../src/field/order.js');
const estimating = await import('../src/field/estimating.js');
const gate = await import('../src/field/measure-gate.js');
const { draftContext } = await import('../src/field/proposal-ai.js');

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' }, b, must };
}
// One job holding a final roof measure (typed, 24.6 sq) and one plan takeoff.
async function fixture(email) {
  const t = await tenant(email);
  const f = await seedRoofr(t);
  const up = await documents.uploadDocument(t.scope, { job_id: f.job.id, file: { upload: true, filename: 'plans.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const opened = await P.openPlan(t.scope, { job_id: f.job.id, document_id: up.ids[0] });
  return { t, f, plan: Number(opened.measure_id), roof: Number(f.measure_id) };
}
const noNaN = (html, where) => assert.ok(!/NaN/.test(html), `${where}: no NaN in the page`);
const PLAN_MSG = /plan takeoff has no roof totals/;
const refuses = (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, PLAN_MSG); return true; };

test('GATE_SOURCES is untouched: a plan takeoff is never gated', () => {
  assert.deepEqual(gate.GATE_SOURCES, ['draw', 'draw+lidar', 'auto']);
});

test('the plan row has zero roof totals and renders without NaN in the Measurements list, the job page, the estimator and the CSV list', async () => {
  const { t, f, plan } = await fixture('zr1@example.com');
  const row = (await q('SELECT source, totals FROM field_measures WHERE id=?', [plan]))[0];
  const totals = typeof row.totals === 'string' ? JSON.parse(row.totals) : row.totals;
  assert.equal(row.source, 'plan'); assert.equal(totals.squares, 0);
  const list = await t.b.get(`/field/measure?project=${t.projectId}&job=${f.job.id}`);
  assert.equal(list.statusCode, 200, list.body.slice(0, 300)); noNaN(list.body, 'measure list');
  const all = await t.b.get(`/field/measure?project=${t.projectId}`);
  assert.equal(all.statusCode, 200, all.body.slice(0, 300)); noNaN(all.body, 'all-measures list');
  assert.match(all.body, /plan takeoff from PDF/i);
  for (const tab of ['overview', 'documents']) {
    const job = await t.b.get(`/field/job?project=${t.projectId}&job=${f.job.id}&tab=${tab}`);
    assert.equal(job.statusCode, 200, `${tab}: ${job.body.slice(0, 200)}`); noNaN(job.body, `job ${tab}`);
  }
  const est = await t.b.get(`/field/estimator?project=${t.projectId}`);
  assert.equal(est.statusCode, 200); noNaN(est.body, 'estimator');
  const ests = await t.b.get(`/field/estimates?project=${t.projectId}&job=${f.job.id}`);
  assert.equal(ests.statusCode, 200); noNaN(ests.body, 'estimates');
  const csv = await t.b.get(`/field/measures.csv?project=${t.projectId}`);
  assert.equal(csv.statusCode, 200); noNaN(csv.body, 'measures.csv');
});

test('the job overview measurement summary ignores a plan takeoff (a plan-only job prints no "0 squares" line; a job with a roof report counts the roof only)', async () => {
  const { t, f } = await fixture('zr2@example.com');
  const mixed = await t.b.get(`/field/job?project=${t.projectId}&job=${f.job.id}&tab=overview`);
  assert.match(mixed.body, /Measurements: 1 report/, 'the plan row is not counted as a roof report');
  assert.match(mixed.body, /24\.6 squares/);
  // a second job that only has the plan takeoff
  const j2 = await t.must('board', { action: 'create', customer_name: 'Plan Only', address: '9 Plan Rd, Richmond KY' });
  const up = await documents.uploadDocument(t.scope, { job_id: j2.id, file: { upload: true, filename: 'only.pdf', mimetype: 'application/pdf', buffer: TWO } });
  await P.openPlan(t.scope, { job_id: j2.id, document_id: up.ids[0] });
  const only = await t.b.get(`/field/job?project=${t.projectId}&job=${j2.id}&tab=overview`);
  assert.equal(only.statusCode, 200);
  assert.doesNotMatch(only.body, /Measurements: \d+ report/, 'no roof summary for a job with only a plan');
  assert.doesNotMatch(only.body, /0 squares/);
});

test('the proposal editor measure picker lists roof measures only, and a proposal refuses a plan measure id', async () => {
  const { t, f, plan, roof } = await fixture('zr3@example.com');
  const made = await proposals.createProposal(t.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: roof });
  const page = await t.b.get(`/field/proposal?project=${t.projectId}&id=${made.id}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 300)); noNaN(page.body, 'proposal editor');
  assert.match(page.body, new RegExp(`<option value="${roof}"`), 'the roof measure is offered');
  assert.doesNotMatch(page.body, new RegExp(`<option value="${plan}"`), 'the plan measure is not offered');
  await assert.rejects(proposals.createProposal(t.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: plan }), refuses);
  await assert.rejects(proposals.updateProposal(t.scope, { id: made.id, revision: made.revision, measure_id: plan, confirm_replace: '1' }), refuses);
});

test('orders and estimates refuse a plan measure id with a 400', async () => {
  const { t, f, plan } = await fixture('zr4@example.com');
  await assert.rejects(orders.startOrderFromTemplate(t.scope, { job_id: f.job.id, measure_id: plan, template_id: 1 }), refuses);
  const est = await estimating.createEstimate(t.scope, { job_id: f.job.id, name: 'Zero path' });
  await assert.rejects(estimating.saveArea(t.scope, { id: est.id, revision: est.revision, area: { kind: 'roof', name: 'Roof', measure_id: plan, geometry: {} } }), refuses);
});

test('the roof report PDF route refuses a plan measure (400) while the roof CSV is unchanged', async () => {
  const { t, plan, roof } = await fixture('zr5@example.com');
  const pdf = await t.b.get(`/field/measure/${plan}.pdf?project=${t.projectId}`);
  assert.equal(pdf.statusCode, 400, pdf.body.slice(0, 200));
  assert.ok(!String(pdf.headers['content-type']).includes('application/pdf'), 'not a PDF');
  assert.match(pdf.body, /A plan takeoff has no roof report; export its CSV\./);
  const roofCsv = await t.b.get(`/field/measure/${roof}.csv?project=${t.projectId}`);
  assert.equal(roofCsv.statusCode, 200); noNaN(roofCsv.body, 'roof csv');
  assert.match(roofCsv.body, /squares/); assert.match(roofCsv.body, /24\.6/);
  const planCsv = await t.b.get(`/field/measure/${plan}.csv?project=${t.projectId}`);
  assert.equal(planCsv.statusCode, 200); noNaN(planCsv.body, 'plan csv');
});

test('the report preview page tiles roof reports only: no plan tile, no plan PDF link; a plan id on the preview URL redirects to the plan page', async () => {
  const { t, f, plan, roof } = await fixture('zr6@example.com');
  const pv = await t.b.get(`/field/measure?project=${t.projectId}&job=${f.job.id}&preview=1`);
  assert.equal(pv.statusCode, 200, pv.body.slice(0, 300)); noNaN(pv.body, 'preview');
  assert.ok(pv.body.includes(`measure=${roof}&amp;preview=1`), 'the roof report is tiled');
  assert.ok(!pv.body.includes(`measure=${plan}&`), 'no tile for the plan');
  assert.ok(!pv.body.includes(`/field/measure/${plan}.pdf`), 'no plan PDF link');
  assert.doesNotMatch(pv.body, /Report \d+ of 2/);
  const asked = await t.b.get(`/field/measure?project=${t.projectId}&job=${f.job.id}&measure=${plan}&preview=1`);
  assert.equal(asked.statusCode, 302);
  assert.equal(asked.headers.location, `/field/plan?measure=${plan}&project=${t.projectId}`);
});

test('proposal-ai draftContext refuses a plan measure id', async () => {
  const { t, f, plan } = await fixture('zr7@example.com');
  await assert.rejects(draftContext(t.scope, { job_id: f.job.id, measure_id: plan }), PLAN_MSG);
});
