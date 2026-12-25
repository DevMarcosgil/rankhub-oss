// Subcoverage and persist-discount on the totals page, including the other-company wall.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-subcov-'));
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
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const layoutOf = async (id) => {
  const raw = (await q('SELECT layout, revision, totals FROM field_estimates WHERE id=?', [id]))[0];
  const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  return { revision: Number(raw.revision), layout: parse(raw.layout), totals: parse(raw.totals) };
};

test('the totals page stores a subcoverage and a discount that keeps its flat amount', async () => {
  const t = await H.tenant('est-subcov@example.com');
  const f = await seedRoofr(t);
  const made = await t.b.post(`/field/estimates?project=${t.projectId}`, { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Hail', kind: 'structure' });
  const id = Number((String(made.headers.location || '').match(/[?&]id=(\d+)/) || [])[1]);
  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&tab=totals`);
  assert.match(html, /name="l_cov_parent"/);
  assert.match(html, /name="l_db_persist"/);
  assert.match(html, /Keep the flat amount/);

  let rev = (await layoutOf(id)).revision;
  let r = await t.b.post(`/field/estimate?project=${t.projectId}`, {
    project: t.projectId, action: 'layout', id, revision: rev, tab: 'totals', l_form: '1',
    l_cov_key: ['A', 'A1'], l_cov_name: ['Dwelling', 'Other'], l_cov_type: ['dwelling', 'other'], l_cov_parent: ['', 'A'],
    l_cov_limit: ['', ''], l_cov_ded: ['', ''], l_cov_reserve: ['', ''],
    l_db_desc: ['Loyalty'], l_db_flat: ['50'], l_db_pct: ['10'], l_db_persist: ['1'],
  });
  assert.equal(r.statusCode, 302, r.body.slice(0, 400));
  let lay = await layoutOf(id);
  assert.equal(lay.layout.coverages[1].parent_key, 'A');
  assert.equal(lay.layout.discounts.before_tax[0].persist, true);
  assert.equal(lay.layout.discounts.before_tax[0].flat_cents, 5000);

  r = await t.b.post(`/field/estimate?project=${t.projectId}`, {
    project: t.projectId, action: 'subcoverage', id, revision: lay.revision, coverage_key: 'A', parent_key: 'A',
  });
  assert.equal(r.statusCode, 400);
  assert.equal((await layoutOf(id)).layout.coverages[0].parent_key, '');

  const other = await H.tenant('est-subcov-other@example.com');
  const denied = await other.b.post(`/field/estimate?project=${other.projectId}`, {
    project: other.projectId, action: 'subcoverage', id, revision: lay.revision, coverage_key: 'A1', parent_key: '',
  });
  assert.equal(denied.statusCode, 404);
  assert.equal((await layoutOf(id)).layout.coverages[1].parent_key, 'A');

  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(toRestCall('field_estimate_subcoverage', { id, revision: lay.revision, coverage_key: 'A1' }).local?.isError);
  const call = toRestCall('field_estimate_subcoverage', { confirm: true, project: t.projectId, id, revision: lay.revision, discount_side: 'before_tax', discount_index: 0, persist: false });
  const res = await app.inject({ method: call.method, url: call.path, payload: call.body, headers: { authorization: `Bearer ${key}` } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 500));
  lay = await layoutOf(id);
  assert.equal(lay.layout.discounts.before_tax[0].persist, false);
  assert.equal(lay.layout.discounts.before_tax[0].pct, 10);
  const shown = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&tab=totals`);
  assert.match(shown, /Under A:/);
});

test('the totals page refuses to keep a discount with no flat amount', async () => {
  const t = await H.tenant('est-disc-persist@example.com');
  const f = await seedRoofr(t);
  const made = await t.b.post(`/field/estimates?project=${t.projectId}`, { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Hail', kind: 'structure' });
  const id = Number((String(made.headers.location || '').match(/[?&]id=(\d+)/) || [])[1]);
  const rev = (await layoutOf(id)).revision;
  const r = await t.b.post(`/field/estimate?project=${t.projectId}`, {
    project: t.projectId, action: 'layout', id, revision: rev, tab: 'totals', l_form: '1',
    l_db_desc: ['Loyalty'], l_db_flat: [''], l_db_pct: ['10'], l_db_persist: ['1'],
  });
  assert.equal(r.statusCode, 400, String(r.body).slice(0, 400));
  assert.match(String(r.body), /flat amount/);
  const lay = await layoutOf(id);
  assert.equal((lay.layout.discounts?.before_tax || []).length, 0);
});

test('keeping a discount with a zero flat amount is refused on the layout form and on the persist button, and the total does not move', async () => {
  const t = await H.tenant('est-disc-persist0@example.com');
  const f = await seedRoofr(t);
  const made = await t.b.post(`/field/estimates?project=${t.projectId}`, { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Hail', kind: 'structure' });
  const id = Number((String(made.headers.location || '').match(/[?&]id=(\d+)/) || [])[1]);
  let rev = (await layoutOf(id)).revision;
  let r = await t.b.post(`/field/estimate?project=${t.projectId}`, {
    project: t.projectId, action: 'layout', id, revision: rev, tab: 'totals', l_form: '1',
    l_db_desc: ['Loyalty'], l_db_flat: [''], l_db_pct: ['10'],
  });
  assert.equal(r.statusCode, 302, String(r.body).slice(0, 300));
  let lay = await layoutOf(id);
  assert.equal(lay.layout.discounts.before_tax[0].persist, false);
  assert.equal(lay.layout.discounts.before_tax[0].flat_cents, 0);
  const totalsBefore = JSON.stringify(lay.totals);
  // The persist button: the stored flat is 0 (normalized), so this must be refused.
  r = await t.b.post(`/field/estimate?project=${t.projectId}`, {
    project: t.projectId, action: 'subcoverage', id, revision: lay.revision, discount_side: 'before_tax', discount_index: 0, persist: '1',
  });
  assert.equal(r.statusCode, 400, String(r.body).slice(0, 300));
  assert.match(String(r.body), /flat amount/);
  lay = await layoutOf(id);
  assert.equal(lay.layout.discounts.before_tax[0].persist, false);
  assert.equal(JSON.stringify(lay.totals), totalsBefore);
  // An explicit zero on the layout form is refused too.
  r = await t.b.post(`/field/estimate?project=${t.projectId}`, {
    project: t.projectId, action: 'layout', id, revision: lay.revision, tab: 'totals', l_form: '1',
    l_db_desc: ['Loyalty'], l_db_flat: ['0'], l_db_pct: ['10'], l_db_persist: ['1'],
  });
  assert.equal(r.statusCode, 400, String(r.body).slice(0, 300));
  assert.equal((await layoutOf(id)).layout.discounts.before_tax[0].persist, false);
  // With a real flat amount the button works.
  r = await t.b.post(`/field/estimate?project=${t.projectId}`, {
    project: t.projectId, action: 'layout', id, revision: lay.revision, tab: 'totals', l_form: '1',
    l_db_desc: ['Loyalty'], l_db_flat: ['25'], l_db_pct: ['10'],
  });
  assert.equal(r.statusCode, 302);
  lay = await layoutOf(id);
  r = await t.b.post(`/field/estimate?project=${t.projectId}`, {
    project: t.projectId, action: 'subcoverage', id, revision: lay.revision, discount_side: 'before_tax', discount_index: 0, persist: '1',
  });
  assert.equal(r.statusCode, 302, String(r.body).slice(0, 300));
  assert.equal((await layoutOf(id)).layout.discounts.before_tax[0].persist, true);
});
