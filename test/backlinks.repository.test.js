// Link repository with MySQL: seeding is idempotent and append-only, read models aggregate the stored
// rows, the category cache round-trips. Follows test/backlinks.engine.test.js conventions; run it with
// a TEST_DATABASE_URL for a scratch database (rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q } = await import('../src/db.js');
const store = await import('../src/backlinks/store.js');
const repo = await import('../src/backlinks/repository.js');
const cats = await import('../src/backlinks/categories.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const WS = 1;
const T = 'acmeroofing.example';

test('seedRepository: registers own + competitor targets and refdomain seeds, twice = same rows', async () => {
  const data = { verticals: { roofing: { competitors: { 'rivalroof.com': { name: 'Rival Roof', refdomains: ['gaf.com', 'bbb.org'] } } } } };
  const a = await repo.seedRepository(WS, { data });
  assert.equal(a.own, repo.OWN_SEED_DOMAINS.length);
  assert.equal(a.competitors, 1);
  assert.equal(a.refdomainSeeds, 2);
  const b = await repo.seedRepository(WS, { data });
  assert.equal(b.refdomainSeeds, 0, 'second seed adds nothing new (append-only, deduped)');
  const targets = await store.listTargets(WS);
  assert.equal(targets.filter((t) => t.kind === 'own').length, repo.OWN_SEED_DOMAINS.length);
  assert.equal(targets.filter((t) => t.kind === 'competitor').length, 1);
});

test('read models: overview, refdomains and anchors over verified rows', async () => {
  await store.addTarget({ workspaceId: WS, domain: T, kind: 'own' });
  await store.addCandidates(WS, T, [
    { sourceUrl: 'https://a.org/post', origin: 'search_google' },
    { sourceUrl: 'https://a.org/other', origin: 'search_bing' },
    { sourceUrl: 'https://b.org/page', origin: 'search_google' },
  ]);
  await store.saveResult(WS, T, { sourceUrl: 'https://a.org/post', status: 'live', href: `https://${T}/`, anchor: 'Roof Repair', rel: 'follow', httpStatus: 200 });
  await store.saveResult(WS, T, { sourceUrl: 'https://a.org/other', status: 'live', href: `https://${T}/gutters`, anchor: 'Gutters', rel: 'follow', httpStatus: 200 });
  await store.saveResult(WS, T, { sourceUrl: 'https://b.org/page', status: 'live', href: `https://${T}/`, anchor: 'Roof Repair', rel: 'nofollow', httpStatus: 200 });

  const o = await repo.repoOverview(WS, T);
  assert.equal(o.referringDomains, 2);
  assert.equal(o.liveReferringDomains, 2);
  assert.equal(o.counts.byStatus.live, 3);

  const rd = await repo.repoRefdomains(WS, T);
  assert.equal(rd[0].source_domain, 'a.org');
  assert.equal(rd[0].live_pages, 2);
  assert.equal(rd[0].sample_anchor, 'Gutters', 'sample anchor is the most recently seen live anchor');

  const anchors = await repo.repoAnchors(WS, T);
  assert.deepEqual(anchors.map((x) => [x.anchor, x.n]), [['Roof Repair', 2], ['Gutters', 1]]);
});

test('categories: cache round-trip and profile over live refdomains', async () => {
  await store.addTarget({ workspaceId: WS, domain: T, kind: 'own' });
  await store.addCandidates(WS, T, [{ sourceUrl: 'https://a.org/post', origin: 'search_google' }, { sourceUrl: 'https://b.org/page', origin: 'search_google' }]);
  await store.saveResult(WS, T, { sourceUrl: 'https://a.org/post', status: 'live', href: `https://${T}/`, anchor: 'x', rel: 'follow', httpStatus: 200 });
  await store.saveResult(WS, T, { sourceUrl: 'https://b.org/page', status: 'live', href: `https://${T}/`, anchor: 'y', rel: 'follow', httpStatus: 200 });
  await cats.saveCategories(WS, 'a.org', ['123', '456']);
  const prof = await cats.categoriesProfile(WS, T);
  assert.equal(prof.referringDomains, 2);
  assert.equal(prof.uncached, 1);
  assert.equal(prof.withoutMatch, 0);
  assert.equal(prof.unclassified, 1, 'b.org was never classified and is reported, not guessed');
  assert.deepEqual(prof.rows, [{ path: '123 › 456', domains: 1, links: 1 }]);

  let calls = 0;
  const dfs = { call: async () => { calls++; return { cost: 0.02, result: [{ items: [{ categories: [789] }] }] }; } };
  const filled = await cats.ensureCategories(WS, ['a.org', 'b.org'], dfs, {});
  assert.equal(calls, 1, 'only the missing domain costs a call');
  assert.equal(filled.filled, 1);
  const prof2 = await cats.categoriesProfile(WS, T);
  assert.equal(prof2.unclassified, 0);
  await cats.saveCategories(WS, 'b.org', null);
  const unmatched = await cats.categoriesProfile(WS, T);
  assert.equal(unmatched.unclassified, 1);
  assert.equal(unmatched.uncached, 0);
  assert.equal(unmatched.withoutMatch, 1);
  await cats.ensureCategories(WS, ['a.org', 'b.org'], dfs);
  assert.equal(calls, 1, 'an empty classification is cached and will not trigger another paid lookup');
});
