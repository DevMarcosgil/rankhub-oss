// G-05 AEO pack DB tests (migration 947): the ai/aeo-pack tool reads the four stored sources
// per project, the GSC import lands in aeo_gsc_snapshots and reads back, and tenants are
// isolated. Run one file at a time with the test DB (AGENTS.md rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { getTool } = await import('../src/tools/registry.js');
await import('../src/tools/aeo-pack.js');
const aeoTool = await import('../src/tools/aeo-pack.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); await resetTables(); });
after(async () => { await app?.close(); await closePool(); });

async function tenant(email) {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES (?, ?, "internal")', [`WS ${email}`, email.split('@')[0]]);
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Brand", ?, 2840)', [ws.insertId, `${email.split('@')[0]}.example`]);
  const project = await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project };
}
const ctx = (t, input = {}, query = {}) => ({
  req: { query, method: 'POST', auth: { user: { ui_mode: 'advanced' } } },
  user: { id: 1 }, workspace: t.workspace, project: t.project, projects: [t.project],
  input: { domain: t.project.domain, run: false, draft: '', ...input },
});

const PULL = JSON.stringify({
  ok: true,
  results: {
    'sc-domain:pack.example': {
      period: { window: '2026-11-27..2026-12-24', totals: { clicks: 7, impressions: 250 }, pages: [{ page: 'https://pack.example/', clicks: 7, impressions: 250, ctr: 0.028 }] },
      periodAiShare: { clicks: 0.1, impressions: 0.25, overallTotals: { clicks: 70, impressions: 1000 } },
    },
  },
});

test('empty project: all four pillars unmeasured, state empty, no invented numbers', async () => {
  const t = await tenant('empty@example.com');
  const vm = await getTool('ai/aeo-pack').handler(ctx(t));
  assert.equal(vm.state, 'empty');
  assert.equal(vm.extra.pack.measuredCount, 0);
  assert.equal(vm.kpis.length, 4);
});

test('import-gsc stores the pull and the pack reads it back (subset, never summed)', async () => {
  const t = await tenant('pack@example.com');
  const saved = await aeoTool.importGscSnapshot(t.workspace.id, t.project.id, 1, PULL, 'pack.example');
  assert.equal(saved.aiClicks, 7); assert.equal(saved.aiImpressions, 250);
  const row = await one('SELECT * FROM aeo_gsc_snapshots WHERE project_id = ?', [t.project.id]);
  assert.equal(Number(row.ai_clicks), 7);
  assert.equal(Number(row.share_impressions), 0.25);

  const vm = await getTool('ai/aeo-pack').handler(ctx(t, { run: true, draft: PULL }, { action: 'import-gsc' }));
  assert.match(vm.message, /Imported the generative-AI pull/);
  const gsc = vm.extra.pack.pillars.find((p) => p.key === 'gsc');
  assert.equal(gsc.status, 'measured');
  assert.equal(gsc.metrics.find((m) => m.label === 'AI share of impressions').value, '25%');
  const count = await one('SELECT COUNT(*) AS n FROM aeo_gsc_snapshots WHERE project_id = ?', [t.project.id]);
  assert.equal(Number(count.n), 2); // direct import + tool import, both recorded
});

test('reviews + listing check pillars measure from stored rows; other tenant sees none of it', async () => {
  const t = await tenant('full@example.com');
  const other = await tenant('other@example.com');
  const now = Date.now();
  for (let i = 0; i < 4; i++) {
    await q('INSERT INTO reviews (project_id, review_id, author, rating, review_time, owner_answer) VALUES (?, ?, "A", 5, ?, "thanks")',
      [t.project.id, `r${i}`, new Date(now - (i * 5 + 1) * 86400000)]);
  }
  await q('INSERT INTO listing_checks (project_id, results) VALUES (?, ?)',
    [t.project.id, JSON.stringify({ summary: { checked: 80, found: 40, match: 36, mismatch: 4 }, rows: [] })]);
  const vm = await getTool('ai/aeo-pack').handler(ctx(t));
  const rev = vm.extra.pack.pillars.find((p) => p.key === 'reviews');
  assert.equal(rev.status, 'measured');
  assert.equal(rev.metrics.find((m) => m.label === 'Reviews (28d)').value, 4);
  const cit = vm.extra.pack.pillars.find((p) => p.key === 'citations');
  assert.equal(cit.status, 'measured');
  assert.equal(cit.headline, '90% of found listings match the profile NAP');

  const vmOther = await getTool('ai/aeo-pack').handler(ctx(other));
  assert.equal(vmOther.extra.pack.measuredCount, 0);
});
