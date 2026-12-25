// test/field.template-carry.db.test.js — Roofr L2 RX-w3-33 (save as template) against the test database: saving a
// proposal as a template carries the proposal's own option edits into the new template's option defaults — its
// upgrades, its added options and its estimate settings — and a proposal made from that template starts with them.
// A proposal with no edits saves exactly as before (no defaults). Fixture names are fake.
// Run alone: node --test --test-concurrency=1 test/field.template-carry.db.test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-tplcarry-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const templates = await import('../src/field/templates.js');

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
  const url = (tool) => `/field/${tool}?format=json&project=${projectId}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must };
}

test('save as template carries the proposal upgrades, its added option and its estimate settings into the template defaults', async () => {
  const a = await tenant('carry@example.com'); const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const src = await templates.readProposalTemplate(a.scope, f.template_id);
  let edits = proposals.addUpgradeEdit(null, 'good', { name: 'Impact-resistant shingles', price: '450.00' });
  edits = proposals.addOptionEdit(edits, src, { copy_of: 'better', label: 'Premium' });
  edits = { ...edits, settings: { show_line_subtotals: false } };
  await proposals.updateProposal(a.scope, { id: made.id, revision: made.revision, option_edits: JSON.stringify(edits) });

  const r = await a.must('proposal', { action: 'save-as-template', id: made.id, name: 'Carried template' });
  const t = await templates.readProposalTemplate(a.scope, r.template_id);
  const good = t.option_defaults.options.good;
  assert.equal(good.upgrades.length, 1, 'the upgrade is in the template defaults');
  assert.equal(good.upgrades[0].name, 'Impact-resistant shingles');
  assert.equal(good.upgrades[0].price_cents, 45000);
  const x1 = t.option_defaults.options.x1;
  assert.equal(x1.copy_of, 'better', 'the added option kept the option it copies');
  assert.equal(x1.label, 'Premium');
  assert.equal(templates.settingsOf(t.option_defaults).show_line_subtotals, false, 'the estimate setting carried');

  const fromNew = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: r.template_id, measure_id: f.measure_id });
  const view = await proposals.readProposal(a.scope, fromNew.id);
  assert.equal(view.option_edits.options.good.upgrades.length, 1, 'a proposal from the new template starts with the upgrade');
  assert.ok(view.options.some(o => o.key === 'x1'), 'and with the added option');
});

test('a proposal with no edits saves as a template with no option defaults, exactly as before', async () => {
  const a = await tenant('plain@example.com'); const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const r = await a.must('proposal', { action: 'save-as-template', id: made.id, name: 'Plain template' });
  const t = await templates.readProposalTemplate(a.scope, r.template_id);
  assert.deepEqual(t.option_defaults, { options: {} });
});
