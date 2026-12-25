// Backlink engine with MySQL: store, discover (fake DataForSEO), verify (fake network), intersect, jobs, tools.
// No real network and no paid call: every page load must stay cache-only (D-402).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const store = await import('../src/backlinks/store.js');
const engine = await import('../src/backlinks/engine.js');
const { intersect } = await import('../src/backlinks/intersect.js');
const jobsMod = await import('../src/jobs/backlink_engine.js');
const { tick } = await import('../src/jobs.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const WS = 1;
const T = 'acmeroofing.example';
const res = (status, body = '') => ({ status, headers: { get: () => null }, text: async () => body, body: { cancel: async () => {} } });
const html = (inner) => `<html><head><title>P</title></head><body><p>${'Local Kentucky business directory text. '.repeat(15)}</p>${inner}</body></html>`;
const net = (routes) => async (url) => routes[url] || (url.endsWith('/robots.txt') ? res(404) : res(404, 'nf'));
const noWait = async () => {};
const neverDfs = { call: async () => { throw new Error('page load must not call DataForSEO'); } };

test('store: candidates dedupe per URL, origins merge, domain seeds never crawled', async () => {
  await store.addCandidates(WS, T, [{ sourceUrl: 'https://a.org/p#frag', origin: 'search_google', query: 'q1' }, { sourceUrl: 'https://A.org/p', origin: 'search_bing' }, { sourceUrl: 'https://www.acmeroofing.example/x', origin: 'search_google' }, { sourceUrl: store.domainSeedUrl('kyrealtors.com'), origin: 'semrush_top10' }]);
  const rows = await q('SELECT * FROM backlinks WHERE target = ? ORDER BY id', [T]);
  assert.equal(rows.length, 2, 'own host skipped, #frag + host case fold into one row');
  assert.equal(rows[0].origin, 'search_google,search_bing');
  assert.equal(rows[1].status, 'unverified');
  const pending = await store.pendingForVerify(WS, T);
  assert.deepEqual(pending.map((p) => p.source_url), ['https://a.org/p']);
  assert.equal((await q('SELECT COUNT(*) n FROM backlink_sources'))[0].n, 3);
});

test('verifyTarget: live -> first/last seen; later page without link -> lost', async () => {
  await store.addCandidates(WS, T, [{ sourceUrl: 'https://a.org/p', origin: 'search_google' }, { sourceUrl: 'https://b.org/q', origin: 'search_google' }]);
  const profile = { domain: T, brands: ['Acme Roofing'], phones: [] };
  const r1 = await engine.verifyTarget({ workspaceId: WS, target: T, profile, wait: noWait, fetchImpl: net({ 'https://a.org/p': res(200, html('<a rel="nofollow" href="https://acmeroofing.example/">CRR</a>')), 'https://b.org/q': res(200, html('<p>Acme Roofing is in Richmond</p>')) }) });
  assert.deepEqual(r1.byStatus, { live: 1, 'mention-only': 1 });
  const a = await one('SELECT * FROM backlinks WHERE source_domain = "a.org"');
  assert.equal(a.rel, 'nofollow');
  assert.equal(a.anchor, 'CRR');
  assert.ok(a.first_seen && a.last_seen && a.last_checked);
  await q('UPDATE backlinks SET last_checked = NOW() - INTERVAL 8 DAY');
  const r2 = await engine.verifyTarget({ workspaceId: WS, target: T, profile, wait: noWait, fetchImpl: net({ 'https://a.org/p': res(200, html('<p>gone</p>')), 'https://b.org/q': res(200, html('<p>nothing</p>')) }) });
  assert.equal(r2.byStatus.lost, 1);
  const a2 = await one('SELECT * FROM backlinks WHERE source_domain = "a.org"');
  assert.equal(a2.status, 'lost');
  assert.equal(String(a2.first_seen), String(a.first_seen), 'first_seen kept');
});

test('discoverTarget: SERP URLs become candidates; cost logged; budget stops before crossing', async () => {
  let calls = 0;
  const dfs = { call: async (endpoint, task) => { calls++; return { cost: 0.002, result: [{ items: [{ type: 'organic', url: `https://dir${calls}.org/${encodeURIComponent(task.keyword).slice(0, 10)}`, rank_absolute: 1 }, { type: 'organic', url: 'https://acmeroofing.example/' }] }] }; } };
  const profile = { domain: T, brands: ['Acme Roofing'], phones: ['555-010-0100'], cities: ['Richmond KY'], trade: 'roofing' };
  const r = await engine.discoverTarget({ workspaceId: WS, target: T, profile, dfs, engines: ['google'], depth: 10 });
  assert.ok(r.calls >= 4);
  // One new candidate per SERP call; own URL skipped. Since PR #621 the run also spends calls on the
  // category cache (ensureCategories), so total calls > SERP calls and created tracks the SERP count.
  assert.equal(r.created, r.summary.byOrigin.search_google, 'one new candidate per SERP call; own URL skipped');
  const run = await one('SELECT * FROM backlink_runs WHERE kind = "discover"');
  assert.equal(Number(run.cost_usd), Math.round(r.calls * 0.002 * 10000) / 10000);
  calls = 0;
  const r2 = await engine.discoverTarget({ workspaceId: WS, target: 'x.com', profile: { ...profile, domain: 'x.com' }, dfs, engines: ['google'], depth: 10, budgetUsd: 0.005 });
  assert.equal(r2.calls, 2, '$0.002 estimate each: the third would cross $0.005');
  assert.equal(r2.summary.stoppedAtBudget, true);
});

test('intersect: 2+ competitors, not us, spam dropped', () => {
  const rows = intersect({ competitors: { 'a.com': ['bbb.org', 'sitelike.org', 'wkyt.com', 'kyrealtors.com'], 'b.com': ['www.bbb.org', 'sitelike.org', 'kyrealtors.com'], 'c.com': ['bbb.org'] }, ours: new Set(['kyrealtors.com']) });
  assert.deepEqual(rows.map((r) => [r.domain, r.count]), [['bbb.org', 3]]);
});

test('backlink_verify job: chunks, then re-queues itself 7 days later', async () => {
  // SaaS worker: a job runs inside its workspace's context, so the workspace must exist.
  await q('INSERT INTO workspaces (id, name, slug, plan) VALUES (?, "Test", "test-ws", "internal")', [WS]);
  jobsMod.engineJobDeps.fetchImpl = net({ 'https://a.org/p': res(200, html('<a href="https://acmeroofing.example">x</a>')) });
  jobsMod.engineJobDeps.wait = noWait;
  await store.addCandidates(WS, T, [{ sourceUrl: 'https://a.org/p', origin: 'search_google' }]);
  await jobsMod.queueVerify(WS, T);
  await tick({ budgetMs: 20000 });
  const done = await one('SELECT * FROM jobs WHERE type = "backlink_verify" AND state = "done"');
  assert.ok(done, 'verify job done');
  const next = await one('SELECT *, DATEDIFF(run_after, NOW()) AS d FROM jobs WHERE type = "backlink_verify" AND state = "queued"');
  assert.ok(next, 'next verify queued');
  assert.ok(Number(next.d) >= 6 && Number(next.d) <= 7);
  assert.equal((await one('SELECT status FROM backlinks')).status, 'live');
});

const ctxFor = (query = {}, extra = {}) => ({ req: { query }, input: { domain: query.domain || '', tab: query.tab || '', run: query.run === '1', include: '' }, workspace: { id: WS, plan: 'internal' }, project: { id: 7, domain: T }, projects: [{ id: 7, domain: T }], dfs: neverDfs, ...extra });

test('Link Scraper: page load is cache-only; Run shows the price; Run + Confirm queues the paid job', async () => {
  const tool = getTool('seo/backlink-engine').handler;
  const vm = await tool(ctxFor({ domain: T }));
  assert.equal(vm.state, 'ok');
  assert.equal((await q('SELECT COUNT(*) n FROM jobs'))[0].n, 0);
  const gate = await tool(ctxFor({ domain: T, run: '1' }));
  assert.match(gate.flash, /Confirm to spend/);
  assert.match(gate.actions[0].href, /confirm=1/);
  assert.equal((await q('SELECT COUNT(*) n FROM jobs'))[0].n, 0, 'no job before Confirm');
  await tool(ctxFor({ domain: T, run: '1', confirm: '1' }));
  const job = await one('SELECT * FROM jobs WHERE type = "backlink_discover"');
  assert.ok(job);
  const payload = typeof job.payload === "string" ? JSON.parse(job.payload) : job.payload;
  assert.ok(payload.budgetUsd <= 3);
});

test('Link Scraper: Semrush CSV import is free and stores candidates', async () => {
  const tool = getTool('seo/backlink-engine').handler;
  const vm = await tool(ctxFor({ domain: T, import: 'semrush', draft: 'Source url,Target url,Anchor,Nofollow\nhttps://kyrealtors.com/m,https://acmeroofing.example/,CRR,false\n' }));
  assert.match(vm.flash, /Imported 1 row/);
  assert.equal((await one('SELECT origin FROM backlinks')).origin, 'semrush_csv');
});

test('Backlinks wrapper: engine tabs read the DB and never call the original handler', async () => {
  await store.addCandidates(WS, T, [{ sourceUrl: 'https://a.org/p', origin: 'search_google' }]);
  await store.saveResult(WS, T, { sourceUrl: 'https://a.org/p', status: 'mention-only', note: 'mentions the brand' });
  const tool = getTool('seo/backlinks').handler;
  const vm = await tool(ctxFor({ domain: T, tab: 'unlinked' }));
  assert.equal(vm.tables[0].rows.length, 1);
  assert.ok(vm.tabs.some((t) => t.key === 'intersect') && vm.tabs.some((t) => t.key === 'overview'));
  const rd = await getTool('seo/referring-domains').handler(ctxFor({ domain: T, tab: 'scraped-live' }));
  assert.equal(rd.state, 'empty');
  const ix = await tool(ctxFor({ domain: T, tab: 'intersect' }));
  assert.ok(ix.tables[0].rows.length > 0, 'roofing competitors from the 10/02 research produce opportunities');
  assert.ok(ix.tables[0].rows.every((r) => r.count >= 2 && r.class !== 'spam'));
});

test('Competitor Backlinks: add, seed, per-competitor table, links to them but not us', async () => {
  const tool = getTool('seo/competitor-backlinks').handler;
  const added = await tool(ctxFor({ add: 'https://www.ThomasQualityConstruction.com/about', label: 'Thomas Quality Construction' }));
  assert.match(added.flash, /Added thomasqualityconstruction\.com/);
  assert.equal(added.tables[0].rows[0].domain, 'thomasqualityconstruction.com');
  const seeded = await tool(ctxFor({ seed: '1' }));
  assert.match(seeded.flash, /Seeded/);
  assert.ok(seeded.tables[0].rows.length > 5);
  const c = 'thomasqualityconstruction.com';
  await store.addCandidates(WS, c, [{ sourceUrl: 'https://wkyt.com/story', origin: 'dfs_backlinks' }, { sourceUrl: 'https://kyrealtors.com/x', origin: 'dfs_backlinks' }]);
  await store.saveResult(WS, c, { sourceUrl: 'https://wkyt.com/story', status: 'live', href: 'https://thomasqualityconstruction.com/', anchor: 'TQC', rel: 'follow' });
  await store.saveResult(WS, c, { sourceUrl: 'https://kyrealtors.com/x', status: 'live', href: 'https://thomasqualityconstruction.com/', anchor: 'TQC', rel: 'follow' });
  await store.addCandidates(WS, T, [{ sourceUrl: 'https://kyrealtors.com/y', origin: 'search_google' }]);
  await store.saveResult(WS, T, { sourceUrl: 'https://kyrealtors.com/y', status: 'live', href: 'https://acmeroofing.example/', rel: 'follow' });
  const all = await tool(ctxFor({ c, view: 'live' }));
  assert.equal(all.tables[0].rows.length, 2);
  const notus = await tool(ctxFor({ c, view: 'notus' }));
  const domains = notus.tables[0].rows.map((r) => r.source_domain);
  assert.ok(domains.includes('wkyt.com'));
  assert.ok(!domains.includes('kyrealtors.com'), 'we already have kyrealtors.com');
  const gate = await tool(ctxFor({ c, run: '1' }));
  assert.match(gate.message, /DataForSEO backlinks seed/);
  assert.equal((await q('SELECT COUNT(*) n FROM jobs WHERE type = "backlink_discover"'))[0].n, 0);
});
