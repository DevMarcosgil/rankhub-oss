// Roof waste guards on the roof-waste action and the MCP tool field_estimate_roof_waste: another project of the same
// workspace (404, nothing changed), a caller without money.edit (refused), a caller without money.view (no amount in the
// result, JSON or MCP), and a title, text or note line (400, nothing changed).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-rwg-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const dataOf = (row) => (typeof row.data === 'string' ? JSON.parse(row.data) : row.data);
const itemRow = async (itemId) => (await q('SELECT data, totals FROM field_estimate_items WHERE id=?', [itemId]))[0];
// Money keys in a JSON body: no *_cents value, no price, cost or amount number, no dollar amount.
const assertNoMoney = (body) => {
  assert.doesNotMatch(body, /_cents"\s*:\s*-?\d/, 'no *_cents value');
  assert.doesNotMatch(body, /"(?:price|cost|amount|margin_pct|hourly_rate)"\s*:\s*-?\d/, 'no price, cost or amount');
  assert.doesNotMatch(body, /\$\s?\d/, 'no dollar amount');
};

// An estimate with a roof area and one priced line typed to 100 SQ at $1.00 material, waste 10%.
async function priced(t) {
  const f = await seedRoofr(t);
  const made = await t.must('estimates', { action: 'create', job_id: f.job.id, name: 'Hail claim', kind: 'structure' });
  const area = await t.must('estimate', { action: 'area-save', id: made.id, revision: made.revision, a_form: 1, a_kind: 'roof', a_name: 'Main roof', a_measure_id: f.measure_id });
  const line = await t.must('estimate', {
    action: 'item-save', id: made.id, revision: area.revision, i_form: 1, i_kind: 'item', i_area_id: area.area.id, i_description: 'Shingles', i_unit: 'SQ',
    i_quantity_source: 'typed', i_quantity: '100', i_waste_pct: '10', i_unit_materials: '1.00',
  });
  return { id: made.id, revision: line.revision, itemId: Number(line.items[0].id), roofId: area.area.id };
}

async function keyFor(workspaceId, userId, scopes = ['read', 'run', 'write']) {
  const k = await createKey({ workspaceId, userId, name: 'roof-waste-guard', scopes, expiresDays: 30 });
  return { authorization: `Bearer ${k.raw}` };
}
// One MCP tool call over the REST path, as an agent would make it, with the given project and key.
async function callMcp(headers, name, args = {}) {
  const c = toRestCall(name, args);
  assert.ok(!c.local, `${name}: refused locally`);
  const r = await app.inject({ method: c.method, url: c.path, payload: c.body, headers });
  return { status: r.statusCode, body: r.body };
}

test('roof-waste on a line of another project of the same workspace is a 404 and changes nothing (action and MCP)', async () => {
  const t = await H.tenant('rwg-proj@example.com');
  const p = await priced(t);
  const before = await itemRow(p.itemId);
  const pr = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other project', `rwg-${crypto.randomBytes(3).toString('hex')}.example`]);
  const other = H.client(t.userId, t.workspaceId, pr.insertId);
  const r = await other.act('estimate', { action: 'roof-waste', id: p.id, revision: p.revision, item_id: p.itemId, apply: '1', roof_waste: JSON.stringify({ waste_pct: 4 }) });
  assert.equal(r.statusCode, 404, r.body.slice(0, 300));
  assert.deepEqual(await itemRow(p.itemId), before, 'the line is unchanged');

  const key = await keyFor(t.workspaceId, t.userId);
  const m = await callMcp(key, 'field_estimate_roof_waste', { confirm: true, project: pr.insertId, id: p.id, revision: p.revision, item_id: p.itemId, apply: true, roof_waste: { waste_pct: 4 } });
  assert.ok(m.status === 404 || /"statusCode":\s*404/.test(m.body), m.body.slice(0, 300));
  assert.deepEqual(await itemRow(p.itemId), before, 'the line is unchanged after the MCP call');
});

test('roof-waste without money.edit is refused, on the action and on the MCP tool, and changes nothing', async () => {
  const t = await H.tenant('rwg-edit@example.com');
  const p = await priced(t);
  const before = await itemRow(p.itemId);
  const rep = await H.withRole(t, 'rwg-viewer@example.com', ['jobs.view', 'jobs.edit'], 'Vic Viewer');
  const r = await rep.act('estimate', { action: 'roof-waste', id: p.id, revision: p.revision, item_id: p.itemId, apply: '1', roof_waste: JSON.stringify({ waste_pct: 4 }) });
  assert.equal(r.statusCode, 403, r.body.slice(0, 300));
  assert.match(r.body, /money\.edit/);
  assert.deepEqual(await itemRow(p.itemId), before);

  const key = await keyFor(t.workspaceId, rep.userId);
  const m = await callMcp(key, 'field_estimate_roof_waste', { confirm: true, project: t.projectId, id: p.id, revision: p.revision, item_id: p.itemId, apply: true, roof_waste: { waste_pct: 4 } });
  assert.ok(m.status === 403 || /"statusCode":\s*403/.test(m.body), m.body.slice(0, 300));
  assert.match(m.body, /money\.edit/);
  assert.deepEqual(await itemRow(p.itemId), before);
});

test('roof-waste for a caller without money.view returns no amount in the JSON result, on the action and on the MCP tool', async () => {
  const t = await H.tenant('rwg-view@example.com');
  const p = await priced(t);
  // money.edit lets the role write the line; money.view is left out, so the result must carry no amount.
  const rep = await H.withRole(t, 'rwg-noview@example.com', ['jobs.view', 'jobs.edit', 'money.edit'], 'Nia NoView');
  const payload = { action: 'roof-waste', id: p.id, revision: p.revision, item_id: p.itemId, apply: '1', roof_waste: JSON.stringify({ waste_pct: 4, rows: [{ key: 'valley', length: 40, coefficient: 0.276 }] }) };
  const r = await rep.act('estimate', payload);
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.ok(JSON.parse(r.body).result, 'the action result is present');
  assertNoMoney(r.body);
  assert.equal(dataOf(await itemRow(p.itemId)).waste_pct, 4, 'the write itself went through');

  const key = await keyFor(t.workspaceId, rep.userId);
  const m = await callMcp(key, 'field_estimate_roof_waste', { confirm: true, project: t.projectId, id: p.id, revision: p.revision + 1, item_id: p.itemId, apply: true, roof_waste: { waste_pct: 6 } });
  assert.equal(m.status, 200, m.body.slice(0, 300));
  assertNoMoney(m.body);
});

test('a title, text or note line is refused by roof-waste with a plain 400 and nothing changes', async () => {
  const t = await H.tenant('rwg-kind@example.com');
  const p = await priced(t);
  let revision = p.revision;
  for (const kind of ['title', 'text', 'note']) {
    const made = await t.must('estimate', { action: 'item-save', id: p.id, revision, item: { kind, description: `Plain ${kind}`, area_id: p.roofId } });
    revision = made.revision;
    const lineId = Number(made.items[0].id);
    const before = await itemRow(lineId);
    const r = await t.act('estimate', { action: 'roof-waste', id: p.id, revision, item_id: lineId, apply: '1', roof_waste: JSON.stringify({ waste_pct: 9 }) });
    assert.equal(r.statusCode, 400, `${kind}: ${r.body.slice(0, 300)}`);
    assert.match(r.body, /priced line/, `${kind}: a plain message`);
    assert.deepEqual(await itemRow(lineId), before, `${kind}: the line is unchanged`);
    const check = await t.act('estimate', { action: 'roof-waste', id: p.id, revision, item_id: lineId, apply: '0', roof_waste: JSON.stringify({ waste_pct: 9 }) });
    assert.equal(check.statusCode, 400, `${kind}: a store-only call is refused too`);
  }
});

test('a revision copy carries a line\'s roof waste table with it', async () => {
  const t = await H.tenant('rwg-rev@example.com');
  const p = await priced(t);
  const saved = await t.must('estimate', { action: 'roof-waste', id: p.id, revision: p.revision, item_id: p.itemId, apply: '1', roof_waste: JSON.stringify({ waste_pct: 7, valley_type: 'open', eave_starter: true, rows: [{ key: 'valley', length: 40 }] }) });
  assert.equal(saved.roof_waste_applied, true);
  const locked = await t.must('estimate', { action: 'lock', id: p.id, revision: saved.revision });
  const made = await t.must('estimate', { action: 'revision-create', id: p.id, revision: locked.revision });
  const rows = await q('SELECT data FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [made.id, t.workspaceId, t.projectId]);
  assert.equal(rows.length, 1, 'the revision has the one line');
  const data = dataOf(rows[0]);
  assert.equal(data.waste_pct, 7, 'the copied percent');
  assert.equal(data.roof_waste.use, true);
  assert.equal(data.roof_waste.valley_type, 'open');
  assert.equal(data.roof_waste.eave_starter, true);
  assert.equal(data.roof_waste.rows[0].length, 40);
  assert.equal(data.roof_waste.rows[0].coefficient, null, 'no coefficient is filled in by the copy');
});
