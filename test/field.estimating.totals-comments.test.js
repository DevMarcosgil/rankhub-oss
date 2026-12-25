// Totals tab: comments text, Print comments, and click-to-edit overhead and profit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-comments-'));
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

const post = (t, fields) => t.b.post(`/field/estimate?project=${t.projectId}`, fields);
const layoutOf = async (id) => {
  const raw = (await q('SELECT layout, revision FROM field_estimates WHERE id=?', [id]))[0];
  return { revision: Number(raw.revision), layout: typeof raw.layout === 'string' ? JSON.parse(raw.layout) : raw.layout };
};

test('the Totals tab has the comments block, the print switch, and click-to-edit overhead and profit', async () => {
  const t = await H.tenant('est-comments@example.com');
  const f = await seedRoofr(t);
  const made = await t.b.post(`/field/estimates?project=${t.projectId}`, { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Hail', kind: 'structure' });
  const id = Number((String(made.headers.location || '').match(/[?&]id=(\d+)/) || [])[1]);
  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&tab=totals`);
  assert.match(html, /id="totals-comments"/);
  assert.match(html, /name="l_comments"/);
  assert.match(html, /Print comments/);
  assert.match(html, /name="l_print_comments"/);
  assert.match(html, /Save overhead and profit/);
  assert.match(html, /Overhead 10 %/);
  assert.match(html, /Profit 10 %/);
  assert.match(html, /totals_part" value="op"/);
  assert.match(html, /totals_part" value="comments"/);

  let rev = (await layoutOf(id)).revision;
  let r = await post(t, { project: t.projectId, action: 'totals-edit', id, revision: rev, tab: 'totals', totals_part: 'comments', l_comments: 'Call the owner', l_print_comments: '1' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 400));
  let lay = await layoutOf(id);
  assert.equal(lay.layout.comments, 'Call the owner');
  assert.equal(lay.layout.print_comments, true);
  assert.equal(lay.layout.overhead_pct, 10);

  r = await post(t, { project: t.projectId, action: 'totals-edit', id, revision: lay.revision, tab: 'totals', totals_part: 'op', l_overhead: '', l_profit: '7' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 400));
  lay = await layoutOf(id);
  assert.equal(lay.layout.overhead_pct, 10);
  assert.equal(lay.layout.profit_pct, 7);
  assert.equal(lay.layout.comments, 'Call the owner');

  r = await post(t, { project: t.projectId, action: 'totals-edit', id, revision: lay.revision, tab: 'totals', totals_part: 'op', l_overhead: '0', l_profit: '0' });
  assert.equal(r.statusCode, 302);
  lay = await layoutOf(id);
  assert.equal(lay.layout.overhead_pct, 0);
  assert.equal(lay.layout.profit_pct, 0);

  // Text that is not a number is refused and the stored percent stays; "12%" reads as 12.
  r = await post(t, { project: t.projectId, action: 'totals-edit', id, revision: lay.revision, tab: 'totals', totals_part: 'op', l_overhead: 'twelve', l_profit: '' });
  assert.equal(r.statusCode, 400, r.body.slice(0, 200));
  assert.equal((await layoutOf(id)).layout.overhead_pct, 0);
  r = await post(t, { project: t.projectId, action: 'totals-edit', id, revision: lay.revision, tab: 'totals', totals_part: 'op', l_overhead: '12%', l_profit: '' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  lay = await layoutOf(id);
  assert.equal(lay.layout.overhead_pct, 12);

  r = await post(t, { project: t.projectId, action: 'totals-edit', id, revision: lay.revision, tab: 'totals', totals_part: 'comments', l_comments: '', l_print_comments: '0' });
  assert.equal(r.statusCode, 302);
  lay = await layoutOf(id);
  assert.equal(lay.layout.comments, '');
  assert.equal(lay.layout.print_comments, false);

  const other = await H.tenant('est-comments-other@example.com');
  const denied = await post(other, { project: other.projectId, action: 'totals-edit', id, revision: lay.revision, totals_part: 'comments', l_comments: 'nope', l_print_comments: '1' });
  assert.equal(denied.statusCode, 404);
  assert.equal((await layoutOf(id)).layout.comments, '');
});

test('the MCP tool saves comments and a typed profit without confirm being skipped', async () => {
  const t = await H.tenant('est-comments-mcp@example.com');
  const f = await seedRoofr(t);
  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key);
  const made = await t.b.post(`/field/estimates?project=${t.projectId}`, { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Wind', kind: 'structure' });
  const id = Number((String(made.headers.location || '').match(/[?&]id=(\d+)/) || [])[1]);
  assert.ok(toRestCall('field_estimate_totals_edit', { id, revision: 1, totals_part: 'comments', comments: 'x' }).local?.isError);
  const call = toRestCall('field_estimate_totals_edit', { confirm: true, project: t.projectId, id, revision: 1, totals_part: 'comments', comments: 'Bring tarps', print_comments: true });
  const res = await app.inject({ method: call.method, url: call.path, payload: call.body, headers: { authorization: `Bearer ${key}` } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 500));
  const lay = await layoutOf(id);
  assert.equal(lay.layout.comments, 'Bring tarps');
  assert.equal(lay.layout.print_comments, true);
  const op = toRestCall('field_estimate_totals_edit', { confirm: true, project: t.projectId, id, revision: lay.revision, totals_part: 'op', profit_pct: 4 });
  const res2 = await app.inject({ method: op.method, url: op.path, payload: op.body, headers: { authorization: `Bearer ${key}` } });
  assert.equal(res2.statusCode, 200, res2.body.slice(0, 500));
  const after = await layoutOf(id);
  assert.equal(after.layout.profit_pct, 4);
  assert.equal(after.layout.overhead_pct, 10);
  assert.equal(after.layout.comments, 'Bring tarps');
});
