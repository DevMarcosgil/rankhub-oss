// test/roofr-l4.order-from-proposal-template.db.test.js - Roofr RX-w3-34: one proposal template feeds a material order.
// The option's material lines are counted from the job's roof measure as a proposal would count them; labor stays off;
// no proposal is needed; another workspace cannot use the template or the job. Nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const orders = await import('../src/field/order.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, must };
}
const rejects = (p, status, re) => assert.rejects(p, (e) => { assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return true; });

test('materialLinesOf keeps measured material lines only', () => {
  const opt = { lines: [{ type: 'material', qty: 3, name: 'a' }, { type: 'labor', qty: 2, name: 'b' }, { type: 'material', qty: 0, name: 'c' }] };
  assert.deepEqual(orders.materialLinesOf(opt).map(l => l.name), ['a']);
  assert.deepEqual(orders.materialLinesOf(null), []);
});

test('a proposal template starts a draft order on the job: same material quantities as a proposal from that template, no labor, no proposal', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const prop = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const pv = await proposals.readProposal(a.scope, prop.id);
  const good = pv.options.find(o => o.key === 'good');
  const expected = good.lines.filter(l => l.type === 'material' && Number(l.qty) > 0).map(l => [l.name, Number(l.qty)]);
  assert.ok(expected.length, 'the fixture has material lines');
  const page = await a.read('order', `&job=${f.job.id}`);
  assert.ok(page.extra.proposal_templates.some(t => Number(t.id) === Number(f.template_id)), 'the job page offers the proposal template');
  const made = await a.must('order', { action: 'start-from-proposal-template', job: String(f.job.id), proposal_template_id: String(f.template_id), option: 'good', measure_id: String(f.measure_id) });
  const lines = await q('SELECT name, qty FROM field_material_order_lines WHERE order_id=? ORDER BY position', [made.order_id]);
  assert.deepEqual(lines.map(l => [l.name, Number(l.qty)]), expected);
  const [row] = await q('SELECT proposal_id, job_id, status, option_key FROM field_material_orders WHERE id=?', [made.order_id]);
  assert.equal(row.proposal_id, null); assert.equal(Number(row.job_id), Number(f.job.id)); assert.equal(row.status, 'draft'); assert.equal(row.option_key, 'good');
  // without measure_id the job's latest roof measure is used
  const again = await orders.startOrderFromProposalTemplate(a.scope, { job_id: f.job.id, template_id: f.template_id });
  assert.equal(again.measure_id, Number(f.measure_id));
  await rejects(orders.startOrderFromProposalTemplate(a.scope, { job_id: f.job.id, template_id: f.template_id, option: 'platinum' }), 404, /not on this template/);
  const b = await tenant('owner-b@example.com');
  await rejects(orders.startOrderFromProposalTemplate(b.scope, { job_id: f.job.id, template_id: f.template_id }), 404, /Job not found/);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_messages'))[0].n), 0);
});

test('an archived template and another project of the same workspace are refused; the refusals leave no order behind', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const templates = await import('../src/field/templates.js');
  const before = Number((await q('SELECT COUNT(*) AS n FROM field_material_orders'))[0].n);
  await templates.archiveProposalTemplate(a.scope, { template_id: f.template_id });
  await rejects(orders.startOrderFromProposalTemplate(a.scope, { job_id: f.job.id, template_id: f.template_id }), 409, /archived/);
  await templates.archiveProposalTemplate(a.scope, { template_id: f.template_id, restore: true });
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example']);
  const other = { workspaceId: a.workspaceId, projectId: p2.insertId, userId: a.userId };
  await rejects(orders.startOrderFromProposalTemplate(other, { job_id: f.job.id, template_id: f.template_id }), 404, /Job not found/);
  await rejects(orders.startOrderFromProposalTemplate(a.scope, { job_id: f.job.id, template_id: 999999 }), 404, /Template not found/);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_material_orders'))[0].n), before, 'a refused start saves nothing');
});
