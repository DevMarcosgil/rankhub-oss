// test/field.proposal-margins.db.test.js — RF-04 (Roofr re-audit 2026-10-30) against the database: the editor's per-option
// profit type and rate, per-line rates linked to the option rate (unlink keeps a line's own rate), gross profit on the
// frozen options, the editor page's fields, and the migration default (no edits = priced exactly as before).
// Needs TEST_DATABASE_URL (CI has MySQL); the pure math is in test/field.proposal-margins.pure.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-prop-margins-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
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
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
const marginPrice = (cost, bp) => Math.round(cost * 10000 / (10000 - bp));
const markupPrice = (cost, bp) => Math.round(cost * (10000 + bp) / 10000);

test('migration 323: the lane B columns and field_proposal_sends exist', async () => {
  const cols = async (t) => (await q(`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?`, [t])).map(r => r.c);
  const pc = await cols('field_proposals');
  for (const c of ['option_edits', 'multi_select', 'chosen_options', 'chosen_upgrades', 'emailed_at', 'texted_at']) assert.ok(pc.includes(c), c);
  const sc = await cols('field_proposal_sends');
  for (const c of ['workspace_id', 'project_id', 'proposal_id', 'channel', 'message_id', 'destination', 'created_by']) assert.ok(sc.includes(c), c);
});

test('no edits = the migration default: Good is still the proportional share of the template price (exact cents as before), mode share, lines linked', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const p = await proposals.readProposal(a.scope, made.id);
  const good = p.options.find(o => o.key === 'good');
  assert.equal(good.total_cents, 905805, 'the pre-migration number');
  assert.equal(good.mode, 'share'); assert.equal(good.pricing, 'markup'); assert.equal(good.rate_bp, 2500);
  assert.ok(good.lines.every(l => l.linked === true && l.show === true && l.rate_bp === 2500));
  assert.equal(good.gross_profit_cents, good.subtotal_cents - good.cost_cents);
  assert.deepEqual(p.option_edits, { options: {} }); assert.equal(p.multi_select, false);
});

test('RF-04: option profit type + rate price every linked line by its own margin (price = cost / (1 - m)); gross profit per line and per option; markup variant', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const upd = await a.must('proposal', { action: 'update-proposal', id: made.id, revision: 1, oe__good__mode: 'line', oe__good__profit_type: 'margin', oe__good__rate_pct: '30' });
  assert.equal(upd.options[0].mode, 'line');
  let p = await proposals.readProposal(a.scope, made.id);
  let good = p.options.find(o => o.key === 'good');
  assert.equal(good.pricing, 'margin'); assert.equal(good.rate_bp, 3000);
  for (const l of good.lines) {
    assert.equal(l.line_total_cents, marginPrice(l.cost_cents, 3000), l.name);
    assert.equal(l.gross_profit_cents, l.line_total_cents - l.cost_cents, l.name);
    assert.equal(l.rate_bp, 3000); assert.equal(l.linked, true);
  }
  assert.equal(good.subtotal_cents, good.lines.reduce((s, l) => s + l.line_total_cents, 0));
  assert.equal(good.gross_profit_cents, good.subtotal_cents - good.cost_cents);
  assert.equal(good.margin_bp, Math.round((good.subtotal_cents - good.cost_cents) * 10000 / good.subtotal_cents));
  assert.deepEqual(p.option_edits.options.good.profit_type, 'margin');
  // markup on the same option: price = cost × 1.25
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: 2, oe__good__mode: 'line', oe__good__profit_type: 'markup', oe__good__rate_pct: '25' });
  p = await proposals.readProposal(a.scope, made.id); good = p.options.find(o => o.key === 'good');
  for (const l of good.lines) assert.equal(l.line_total_cents, markupPrice(l.cost_cents, 2500), l.name);
  // Better and Best are untouched by Good's edits
  assert.equal(p.options.find(o => o.key === 'better').mode, 'share');
  assert.equal((await a.act('proposal', { action: 'update-proposal', id: made.id, revision: 3, oe__good__profit_type: 'margin', oe__good__rate_pct: '120' })).statusCode, 400, 'a margin of 120 % is refused');
});

test('RF-04: unlinking a line keeps its own rate while the option rate moves the linked ones; relinking follows the option again; a hidden line stays in the total', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const labor = f.catalog['Install labor']; const dump = f.catalog['Dump fee'];
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]); // the fixture leaves one cost NULL (sending is blocked on it); price it so the send below is allowed
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: 1, oe__good__mode: 'line', oe__good__profit_type: 'margin', oe__good__rate_pct: '30',
    [`oe__good__line__${labor}__linked`]: '0', [`oe__good__line__${labor}__rate_pct`]: '10', [`oe__good__line__${dump}__show`]: '0' });
  let p = await proposals.readProposal(a.scope, made.id); let good = p.options.find(o => o.key === 'good');
  const lab = good.lines.find(l => l.catalog_id === labor); const dmp = good.lines.find(l => l.catalog_id === dump);
  assert.equal(lab.linked, false); assert.equal(lab.rate_bp, 1000); assert.equal(lab.line_total_cents, marginPrice(lab.cost_cents, 1000));
  assert.equal(dmp.show, false); assert.equal(dmp.line_total_cents, marginPrice(dmp.cost_cents, 3000), 'hidden, still priced');
  assert.equal(good.subtotal_cents, good.lines.reduce((s, l) => s + l.line_total_cents, 0), 'the hidden line is in the subtotal');
  // the option rate moves to 40 %: linked lines follow, the unlinked one keeps 10 %
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: 2, oe__good__mode: 'line', oe__good__profit_type: 'margin', oe__good__rate_pct: '40', [`oe__good__line__${labor}__linked`]: '0', [`oe__good__line__${labor}__rate_pct`]: '10' });
  p = await proposals.readProposal(a.scope, made.id); good = p.options.find(o => o.key === 'good');
  for (const l of good.lines) assert.equal(l.line_total_cents, marginPrice(l.cost_cents, l.catalog_id === labor ? 1000 : 4000), l.name);
  // relink: the line follows the option rate again
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: 3, oe__good__mode: 'line', oe__good__profit_type: 'margin', oe__good__rate_pct: '40', [`oe__good__line__${labor}__linked`]: '1' });
  p = await proposals.readProposal(a.scope, made.id); good = p.options.find(o => o.key === 'good');
  assert.equal(good.lines.find(l => l.catalog_id === labor).line_total_cents, marginPrice(good.lines.find(l => l.catalog_id === labor).cost_cents, 4000));
  // the customer JSON never shows the hidden line, the cost, the rate or the gross profit
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 4 });
  const j = (await createBrowser(app).get(`${sent.public_path}?format=json`)).json();
  const pubGood = j.options.find(o => o.key === 'good');
  assert.ok(!pubGood.lines.some(l => l.name === 'Dump fee'), 'hidden line off the customer page');
  assert.equal(pubGood.total_cents, good.total_cents, 'but the total still includes it');
  assert.equal(pubGood.lines[0].cost_cents, undefined); assert.equal(pubGood.lines[0].rate_bp, undefined); assert.equal(pubGood.gross_profit_cents, undefined);
});

test('the editor page carries the per-option and per-line fields and the live COGS / subtotal / gross profit summary', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
  assert.match(html, /name="oe__good__profit_type"/); assert.match(html, /name="oe__good__rate_pct"/); assert.match(html, /name="oe__best__mode"/);
  assert.match(html, new RegExp(`name="oe__good__line__${f.catalog['Install labor']}__rate_pct"`));
  assert.match(html, new RegExp(`name="oe__good__line__${f.catalog['Install labor']}__linked"`));
  assert.match(html, new RegExp(`name="oe__good__line__${f.catalog['Dump fee']}__show"`));
  assert.match(html, new RegExp(`name="oe__good__line__${f.catalog['Dump fee']}__section"`));
  assert.match(html, /data-sum="cost"/); assert.match(html, /data-sum="gp"/); assert.match(html, /name="multi_select"/);
  assert.match(html, /Gross profit/);
});
