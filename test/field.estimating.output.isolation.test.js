// Isolation and permission checks for the estimate output routes and tools: the PDF, spreadsheet and XML downloads,
// claim totals, revision-create, audit-save and audit-correct. Each one is called from another workspace, from another
// project of the same workspace, and by a caller without the permission it needs (money.view for downloads and totals,
// money.edit for writes). Each refusal is paired with a positive call by the owner, so a refusal cannot pass by accident.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-iso-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const rev = async (id) => Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
const idFrom = (r) => Number((String(r.headers.location).match(/[?&]id=(\d+)/) || [])[1]);

// The owner's own estimates in project one: a draft with one line (for audit) and a locked one (for revision-create).
async function setup(email) {
  const t = await H.tenant(email);
  const f = await seedRoofr(t);
  const draft = idFrom(await t.b.post(`/field/estimates?project=${t.projectId}`, { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Hail claim', kind: 'structure' }));
  assert.ok(draft);
  let r = await t.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'item-save', id: draft, revision: await rev(draft), i_form: '1', i_description: 'Shingles', i_action: 'replace', i_unit: 'SQ', i_quantity: '10', i_unit_materials: '50.00', i_waste_pct: '8' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const locked = idFrom(await t.b.post(`/field/estimates?project=${t.projectId}`, { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Locked one', kind: 'structure' }));
  r = await t.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'item-save', id: locked, revision: await rev(locked), i_form: '1', i_description: 'Felt', i_unit: 'SQ', i_quantity: '1', i_unit_materials: '4.00' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  r = await t.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'lock', id: locked, revision: await rev(locked) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  return { t, f, draft, locked };
}

// Another project of the same workspace, used by the same owner.
async function sibling(t) {
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second brand', `second-${crypto.randomBytes(3).toString('hex')}.example`]);
  return { projectId: p.insertId, b: H.client(t.userId, t.workspaceId, p.insertId).b };
}

const writeAs = (c, id, action, extra = {}) => c.b.post(`/field/estimate?project=${c.projectId}`, { project: c.projectId, action, id, ...extra });

test('PDF, spreadsheet and XML downloads refuse another workspace, another project and a caller without money.view', async () => {
  const { t, draft } = await setup('dl-owner@example.com');
  const other = await H.tenant('dl-other-ws@example.com');
  const sib = await sibling(t);
  const hidden = await H.withRole(t, 'dl-hidden@example.com', ['jobs.view'], 'No Money');
  for (const ext of ['pdf', 'xlsx', 'xml']) {
    const own = await t.b.get(`/field/estimate/${draft}.${ext}?project=${t.projectId}`);
    assert.equal(own.statusCode, 200, `${ext} owner: ${own.body.slice(0, 200)}`);
    const wsOther = await other.b.get(`/field/estimate/${draft}.${ext}?project=${other.projectId}`);
    assert.equal(wsOther.statusCode, 404, `${ext} other workspace`);
    const proj = await sib.b.get(`/field/estimate/${draft}.${ext}?project=${sib.projectId}`);
    assert.equal(proj.statusCode, 404, `${ext} other project`);
    const blind = await hidden.b.get(`/field/estimate/${draft}.${ext}?project=${t.projectId}`);
    assert.equal(blind.statusCode, 403, `${ext} without money.view: ${blind.body.slice(0, 200)}`);
    assert.match(blind.body, /"denied":"money\.view"/);
  }
});

test('claim totals refuse another workspace and another project of the same workspace', async () => {
  const { t, f } = await setup('ct-owner@example.com');
  const other = await H.tenant('ct-other-ws@example.com');
  const sib = await sibling(t);
  const own = await t.b.get(`/field/claim-totals?format=json&project=${t.projectId}&job=${f.job.id}`);
  assert.equal(own.statusCode, 200, own.body.slice(0, 200));
  assert.match(own.body, /Hail claim/);
  const wsOther = await other.b.get(`/field/claim-totals?format=json&project=${other.projectId}&job=${f.job.id}`);
  assert.ok(wsOther.statusCode !== 200 || !wsOther.body.includes('Hail claim'), `other workspace: ${wsOther.statusCode}`);
  assert.ok(!wsOther.body.includes('Shingles') && !/"rcv_cents":\s*\d/.test(wsOther.body));
  const proj = await sib.b.get(`/field/claim-totals?format=json&project=${sib.projectId}&job=${f.job.id}`);
  assert.ok(proj.statusCode !== 200 || !proj.body.includes('Hail claim'), `other project: ${proj.statusCode}`);
  assert.ok(!/"rcv_cents":\s*\d/.test(proj.body));
});

test('claim totals without money.view return the estimates but no amount', async () => {
  const { t, f } = await setup('ct-hide-owner@example.com');
  const hidden = await H.withRole(t, 'ct-hidden@example.com', ['jobs.view'], 'No Money');
  const r = await hidden.b.get(`/field/claim-totals?format=json&project=${t.projectId}&job=${f.job.id}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.match(r.body, /Hail claim/);
  assert.ok(!/\$\d/.test(r.body));
  assert.ok(!/"(rcv|net_claim|subtotal)_cents":\s*\d/.test(r.body));
});

test('revision-create refuses another workspace, another project and a caller without money.edit', async () => {
  const { t, locked } = await setup('rc-owner@example.com');
  const other = await H.tenant('rc-other-ws@example.com');
  const sib = await sibling(t);
  const hidden = await H.withRole(t, 'rc-hidden@example.com', ['jobs.view'], 'No Edit');
  const copies = async () => (await q('SELECT COUNT(*) AS n FROM field_estimates WHERE parent_estimate_id=?', [locked]))[0].n;
  let r = await writeAs(other, locked, 'revision-create', { revision: await rev(locked) });
  assert.notEqual(r.statusCode, 302, 'other workspace');
  assert.equal(Number(await copies()), 0);
  r = await writeAs(sib, locked, 'revision-create', { revision: await rev(locked) });
  assert.notEqual(r.statusCode, 302, 'other project');
  assert.equal(Number(await copies()), 0);
  r = await writeAs(hidden, locked, 'revision-create', { revision: await rev(locked) });
  assert.equal(r.statusCode, 403, `without money.edit: ${r.body.slice(0, 200)}`);
  assert.match(r.body, /money\.edit/);
  assert.equal(Number(await copies()), 0);
  r = await writeAs(t, locked, 'revision-create', { revision: await rev(locked) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.equal(Number(await copies()), 1);
});

test('audit-save refuses another workspace, another project and a caller without money.edit', async () => {
  const { t, draft } = await setup('as-owner@example.com');
  const other = await H.tenant('as-other-ws@example.com');
  const sib = await sibling(t);
  const hidden = await H.withRole(t, 'as-hidden@example.com', ['jobs.view'], 'No Edit');
  const rules = async () => (await q('SELECT audit_rules FROM field_estimates WHERE id=?', [draft]))[0].audit_rules;
  const before = await rules();
  const extra = { audit_rules: JSON.stringify({ off: [], expected_waste_pct: 10, max_unit_materials_cents: null, acked: [] }) };
  let r = await writeAs(other, draft, 'audit-save', { ...extra, revision: await rev(draft) });
  assert.notEqual(r.statusCode, 302, 'other workspace');
  assert.equal(await rules(), before);
  r = await writeAs(sib, draft, 'audit-save', { ...extra, revision: await rev(draft) });
  assert.notEqual(r.statusCode, 302, 'other project');
  assert.equal(await rules(), before);
  r = await writeAs(hidden, draft, 'audit-save', { ...extra, revision: await rev(draft) });
  assert.equal(r.statusCode, 403, `without money.edit: ${r.body.slice(0, 200)}`);
  assert.match(r.body, /money\.edit/);
  assert.equal(await rules(), before);
  r = await writeAs(t, draft, 'audit-save', { ...extra, revision: await rev(draft) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.notEqual(await rules(), before);
});

test('audit-correct refuses another workspace, another project and a caller without money.edit', async () => {
  const { t, draft } = await setup('ac-owner@example.com');
  const other = await H.tenant('ac-other-ws@example.com');
  const sib = await sibling(t);
  const hidden = await H.withRole(t, 'ac-hidden@example.com', ['jobs.view'], 'No Edit');
  const waste = async () => { const d = (await q('SELECT data FROM field_estimate_items WHERE estimate_id=?', [draft]))[0].data; return Number((typeof d === 'string' ? JSON.parse(d) : d).waste_pct); };
  let r = await writeAs(t, draft, 'audit-save', { revision: await rev(draft), audit_rules: JSON.stringify({ off: [], expected_waste_pct: 10, max_unit_materials_cents: null, acked: [] }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.equal(await waste(), 8);
  r = await writeAs(other, draft, 'audit-correct', { revision: await rev(draft), apply: '1' });
  assert.notEqual(r.statusCode, 302, 'other workspace');
  assert.equal(await waste(), 8);
  r = await writeAs(sib, draft, 'audit-correct', { revision: await rev(draft), apply: '1' });
  assert.notEqual(r.statusCode, 302, 'other project');
  assert.equal(await waste(), 8);
  r = await writeAs(hidden, draft, 'audit-correct', { revision: await rev(draft), apply: '1' });
  assert.equal(r.statusCode, 403, `without money.edit: ${r.body.slice(0, 200)}`);
  assert.match(r.body, /money\.edit/);
  assert.equal(await waste(), 8);
  r = await writeAs(t, draft, 'audit-correct', { revision: await rev(draft), apply: '1' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.equal(await waste(), 10);
});
