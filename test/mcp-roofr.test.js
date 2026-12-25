// Roofr MCP tools, end to end: each named tool's REST call runs with a real API key against the real tool routes, so a wrong
// action name or a dropped field fails here. The mapping alone is covered by test/mcp-r14.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-mcp-roofr-'));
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
const proposals = await import('../src/field/proposals.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

// A tenant whose calls go through an rh_ key, the way the MCP server sends them.
async function tenant(email) {
  const t = await H.tenant(email);
  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  t.call = async (name, args = {}) => {
    const c = toRestCall(name, { ...args, project: t.projectId });
    assert.ok(!c.local, `${name}: refused locally`);
    return app.inject({ method: c.method, url: c.path, payload: c.body, headers: { authorization: `Bearer ${key}` } });
  };
  return t;
}
const idOf = async (t, name) => Number((await one('SELECT id FROM field_catalog WHERE workspace_id=? AND project_id=? AND name=?', [t.workspaceId, t.projectId, name])).id);

test('a write without confirm never makes a REST call', () => {
  for (const [name, args] of [['field_roof_parts_load', {}], ['field_proposal_parts', { id: 1, revision: 1, option: 'good', pick: [] }], ['field_proposal_part_price', { id: 1, revision: 1, catalog_id: 1, cost: '2.50' }], ['field_proposal_part_qty', { id: 1, revision: 1, option: 'good', catalog_id: 1, qty: '3' }], ['field_order_start', { proposal: 1, option: 'good' }]]) {
    assert.ok(toRestCall(name, args).local?.isError, `${name} refuses without confirm`);
  }
});

test('the roof parts tools load, tick, set a quantity, price and read through the tool routes', async () => {
  const t = await tenant('mcp-roofr@example.com');
  const f = await seedRoofr(t);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);

  const loaded = await t.call('field_roof_parts_load', { confirm: true });
  assert.equal(loaded.statusCode, 200, loaded.body);
  const part = await idOf(t, 'Starter strip - rakes');
  assert.equal((await one('SELECT cost_cents FROM field_catalog WHERE id=?', [part])).cost_cents, null, 'a loaded part has no price');
  const cat = await t.call('field_catalog', { search: 'Starter strip' });
  assert.equal(cat.statusCode, 200, cat.body); assert.equal(JSON.parse(cat.body).state, 'ok');

  const made = await proposals.createProposal(t.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const read = () => proposals.readProposal(t.scope, made.id);
  const good = (p) => p.options.find(o => o.key === 'good');
  let p = await read();
  const ticked = await t.call('field_proposal_parts', { confirm: true, id: made.id, revision: p.revision, option: 'good', pick: [...good(p).lines.map(l => l.catalog_id), part] });
  assert.equal(ticked.statusCode, 200, ticked.body);
  p = await read();
  assert.ok(good(p).lines.some(l => l.catalog_id === part), 'the part is on the option');
  assert.equal(good(p).ready, false, 'an unpriced part keeps the option incomplete');

  const shown = await t.call('field_proposal', { id: made.id });
  assert.equal(shown.statusCode, 200, shown.body);
  assert.ok(JSON.parse(shown.body).extra.p.options.find(o => o.key === 'good').unpriced_count >= 1, 'the read says what still needs a price');

  const qty = await t.call('field_proposal_part_qty', { confirm: true, id: made.id, revision: p.revision, option: 'good', catalog_id: part, qty: '4' });
  assert.equal(qty.statusCode, 200, qty.body);
  p = await read();
  assert.equal(Number(good(p).lines.find(l => l.catalog_id === part).qty), 4);

  const priced = await t.call('field_proposal_part_price', { confirm: true, id: made.id, revision: p.revision, option: 'good', catalog_id: part, cost: '2.50' });
  assert.equal(priced.statusCode, 200, priced.body);
  assert.equal(Number((await one('SELECT cost_cents FROM field_catalog WHERE id=?', [part])).cost_cents), 250);
  p = await read();
  assert.equal(good(p).ready, true, 'priced: the option has a total');

  const again = await t.call('field_proposal_part_price', { confirm: true, id: made.id, revision: p.revision, option: 'good', catalog_id: part, cost: '9.99' });
  assert.equal(again.statusCode, 409, 'a price already there is not overwritten');
  assert.equal(Number((await one('SELECT cost_cents FROM field_catalog WHERE id=?', [part])).cost_cents), 250);
});

test('the list tools answer through the tool routes', async () => {
  const t = await tenant('mcp-roofr-lists@example.com');
  for (const [name, args] of [['field_change_orders', { q: 'x' }], ['field_orders', { oq: 'x' }], ['field_templates', {}], ['crm_payments', { tab: 'invoices', invq: 'x' }]]) {
    const r = await t.call(name, args);
    assert.equal(r.statusCode, 200, `${name}: ${r.body.slice(0, 300)}`);
    assert.ok(['ok', 'empty'].includes(JSON.parse(r.body).state), name);
  }
  const listed = JSON.parse((await t.call('crm_payments', { tab: 'invoices', invq: 'x' })).body);
  assert.equal(listed.extra.invList.search, 'x', 'the invoice filter reached the list');
});
