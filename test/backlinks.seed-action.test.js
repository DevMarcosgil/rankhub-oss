// Link Scraper seed action with MySQL: seedRepository() shipped in PR #621 with no caller — this suite
// pins the owner-triggered wiring on seo/backlink-engine. POST seed=1 registers the repository seed set
// (own domains + tracked competitors + their referring-domain seeds) for $0 (the seed data is a local
// file; the dfs stub throws on any paid call), records a 'seed' run, and is idempotent. A GET with
// seed=1 must NOT seed (BUG-062: writes are POST-only). Follows test/backlinks.engine.test.js
// conventions; run with a TEST_DATABASE_URL for a scratch database (rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const store = await import('../src/backlinks/store.js');
const repo = await import('../src/backlinks/repository.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const WS = 1;
const T = 'acmeroofing.example';
const neverDfs = { call: async () => { throw new Error('seeding must not call DataForSEO'); } };
const ctxFor = (query = {}, method = 'GET') => ({
  req: { method, query },
  input: { domain: query.domain || '', tab: '', run: query.run === '1', include: '' },
  workspace: { id: WS, plan: 'internal' },
  project: { id: 7, domain: T },
  projects: [{ id: 7, domain: T }],
  dfs: neverDfs,
});

test('Link Scraper seed action: POST seed=1 seeds the repository ($0), records a run, twice = same rows', async () => {
  const tool = getTool('seo/backlink-engine').handler;
  const vm = await tool(ctxFor({ domain: T, seed: '1' }, 'POST'));
  assert.match(vm.flash, /Seeded the link repository/);
  assert.match(vm.flash, /\$0/);

  const targets = await store.listTargets(WS);
  assert.equal(targets.filter((t) => t.kind === 'own').length, repo.OWN_SEED_DOMAINS.length, 'all own seed domains registered');
  // One target row per unique competitor domain (a domain tracked in two verticals is one target).
  const expectedCompetitors = new Set(repo.competitorSeeds().filter((c) => c.domain && !repo.OWN_SEED_DOMAINS.includes(c.domain)).map((c) => c.domain)).size;
  assert.equal(targets.filter((t) => t.kind === 'competitor').length, expectedCompetitors, 'all tracked competitors registered');

  const run = await one('SELECT * FROM backlink_runs WHERE kind = "seed"');
  assert.ok(run, 'a seed run is recorded');
  assert.equal(Number(run.cost_usd), 0, 'seed run costs $0');
  assert.equal(run.state, 'done');

  const rowsAfterFirst = (await q('SELECT COUNT(*) n FROM backlinks'))[0].n;
  assert.ok(rowsAfterFirst > 0, 'referring-domain seeds landed as candidate rows');

  const vm2 = await tool(ctxFor({ domain: T, seed: '1' }, 'POST'));
  assert.match(vm2.flash, /0 new referring-domain seeds/, 'second seed reports nothing new');
  assert.equal((await q('SELECT COUNT(*) n FROM backlinks'))[0].n, rowsAfterFirst, 'second seed adds no rows (append-only, deduped)');
});

test('Link Scraper seed action: GET seed=1 does not seed', async () => {
  const tool = getTool('seo/backlink-engine').handler;
  await tool(ctxFor({ domain: T, seed: '1' }, 'GET'));
  const targets = await store.listTargets(WS);
  assert.equal(targets.filter((t) => t.kind === 'competitor').length, 0, 'no competitors seeded by a GET');
  assert.equal((await q('SELECT COUNT(*) n FROM backlink_runs WHERE kind = "seed"'))[0].n, 0, 'no seed run recorded by a GET');
});
