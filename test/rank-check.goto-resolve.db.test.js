process.env.GOTO_RESOLVE = 'on'; // goto lookups are opt-in (default off, PENDING-MARCOS #31); these tests use a fake fetch
// D-473, database part: a rank check on a Google SERP whose links are goto-wrapped (real response of 2026-11-14,
// trimmed) stores our exact page when the goto link resolves, and our site root with url_exact false when it does not.
// Only our own hit is resolved (one request per keyword at most). DataForSEO and Google are fakes: no network, no spend.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
await import('../src/jobs/index.js');
const { enqueue, tick } = await import('../src/jobs.js');
const { q, one } = await import('../src/db.js');
const { rankCheckDeps } = await import('../src/jobs/rank_check.js');
const { extractResult, clearGotoCache, isGotoUrl } = await import('../src/data/dataforseo.js');
const { rankUrlCell, trackingPairs } = await import('../src/tools/seo-engines.js');
const { cannibalization } = await import('../src/engines/ranktrack.js');
const { linkOpportunities } = await import('../src/engines/internal-links.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(async () => { await resetTables(); clearGotoCache(); });
after(async () => { rankCheckDeps.gotoFetch = undefined; const { closePool } = await import('../src/db.js'); await closePool(); });

const RAW = fs.readFileSync(new URL('./fixtures/dfs/goto-organic-advanced-2026-11-14.json', import.meta.url), 'utf8');
const OUR_PARAM = 'CAESdwHEIkXXQag3TeQYhN7HWujO3V-ptv18g-Ine_NuUT_eZnNvmUSU6z8rN9y827Ce5iXUjVRuHmZIi1GSmeYJqkOmXylfCAchb3pAbzSifdYNnLlqfargSIJR1cReHRQkol1XgaOq2pTuhvg5of6MxRmTf6nIOt2g';
const EXACT = 'https://legacyservices.example/commercial-roofing-services-richmond-ky/';
const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

async function seed() {
  const w = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-goto", "internal")');
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Legacy Services Group", "legacyservices.example", 1017874)', [w.insertId]);
  await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, "roof repair richmond ky", 1017874, "desktop", 300)', [p.insertId]);
  await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, "commercial roofing richmond ky", 1017874, "desktop", 100)', [p.insertId]);
  return { workspaceId: w.insertId, projectId: p.insertId };
}

async function runDay(s, runDate, gotoFetch) {
  // The real adapter runs extractResult on every live and cached read; the fake does the same on a fresh copy.
  rankCheckDeps.call = async () => ({ result: extractResult(JSON.parse(RAW)), cost: 0.002, cached: false, fetchedAt: new Date() });
  rankCheckDeps.gotoFetch = gotoFetch;
  const id = await enqueue('rank_check', { key: `rank:${s.projectId}:${runDate}`, projectId: s.projectId, runDate }, { workspaceId: s.workspaceId, dedupe: true });
  for (let i = 0; i < 15; i++) {
    await tick({ budgetMs: 20000 });
    const row = await one('SELECT state, last_error, result FROM jobs WHERE id = ?', [id]);
    if (row.state === 'done' || row.state === 'failed') { assert.equal(row.state, 'done', row.last_error); return pj(row.result); }
  }
  throw new Error('job did not finish');
}

test('the goto link of our hit resolves: rank_runs, top10 and the stored SERP rows carry the exact page', async () => {
  const s = await seed();
  const calls = [];
  const res = await runDay(s, '2026-11-14', async (url, opts) => {
    calls.push({ url, opts });
    return { status: 302, headers: new Headers({ location: EXACT }) };
  });
  assert.equal(res.checked, 2);
  assert.equal(calls.length, 1, 'one request: our hit only, and the second keyword hits the in-process cache');
  assert.equal(new URL(calls[0].url).searchParams.get('url'), OUR_PARAM);
  assert.equal(calls[0].opts.redirect, 'manual');
  const rows = await q('SELECT * FROM rank_runs WHERE project_id = ? ORDER BY keyword_id', [s.projectId]);
  for (const row of rows) {
    assert.equal(row.position, 5);
    assert.equal(row.url, EXACT);
    assert.equal(pj(row.serp_features).url_exact, true);
    const top = pj(row.top10);
    assert.equal(top.find((t) => t.rank === 5).url, EXACT);
    assert.equal(top.find((t) => t.rank === 5).exact, undefined, 'an exact url carries no flag');
    assert.ok(top.every((t) => !isGotoUrl(t.url) && t.domain !== 'google.com'));
    assert.equal(top.find((t) => t.rank === 1).url, 'https://www.homeadvisor.com/', 'competitors are not resolved: site root');
    assert.equal(top.find((t) => t.rank === 1).exact, false);
  }
  const own = await q('SELECT url FROM rank_serp_rows WHERE project_id = ? AND is_own = 1', [s.projectId]);
  assert.equal(own.length, 2);
  assert.ok(own.every((r) => r.url === EXACT));
  const google = await one('SELECT COUNT(*) AS n FROM rank_serp_rows WHERE project_id = ? AND (domain = "google.com" OR url LIKE "%google.com/goto%")', [s.projectId]);
  assert.equal(Number(google.n), 0);
  const pages = await q('SELECT p.url FROM onpage_campaign_pages p JOIN onpage_campaigns c ON c.id = p.campaign_id WHERE c.project_id = ?', [s.projectId]);
  assert.ok(pages.length && pages.every((p) => p.url === EXACT), 'the striking-distance pair uses the exact page');
});

test('the goto link does not resolve: the position is kept, no page is claimed (url NULL, site root only in serp_features)', async () => {
  const s = await seed();
  let n = 0;
  const res = await runDay(s, '2026-11-14', async () => { n++; return { status: 200, headers: new Headers() }; });
  assert.equal(res.checked, 2);
  assert.equal(res.errors, 0);
  assert.equal(n, 2, 'a failure is not cached, so each keyword tries once');
  const rows = await q('SELECT * FROM rank_runs WHERE project_id = ?', [s.projectId]);
  for (const row of rows) {
    assert.equal(row.position, 5);
    assert.equal(row.url, null, 'our home page is not stored as the ranking page');
    assert.equal(pj(row.serp_features).url_exact, false);
    assert.equal(pj(row.serp_features).site_url, 'https://legacyservices.example/');
    assert.equal(rankUrlCell(row, pj(row.serp_features)), 'legacyservices.example · page hidden by Google');
  }
  // Readers of rank_runs.url never see the stand-in as a page.
  const pages = await q('SELECT p.url FROM onpage_campaign_pages p JOIN onpage_campaigns c ON c.id = p.campaign_id WHERE c.project_id = ?', [s.projectId]);
  assert.deepEqual(pages, [], 'no striking-distance on-page pair for the home page');
  assert.deepEqual(await trackingPairs(s.projectId), [], 'Import from Position Tracking skips it');
  assert.deepEqual(linkOpportunities([{ url: 'https://legacyservices.example/about/', title: 'Commercial roofing richmond ky experts', status: 200 }], [], rows), [], 'no internal-link advice to the home page');
  const own = await q('SELECT url FROM rank_serp_rows WHERE project_id = ? AND is_own = 1', [s.projectId]);
  assert.ok(own.length && own.every((r) => r.url === null), 'stored SERP rows hold no stand-in url');
  // One day exact, one day not: still one page, not two.
  await runDay(s, '2026-11-15', async () => ({ status: 302, headers: new Headers({ location: EXACT }) }));
  const all = await q('SELECT * FROM rank_runs WHERE project_id = ?', [s.projectId]);
  assert.deepEqual(cannibalization(all), []);
});

test('a fetch that throws is a failure like any other, never a failed keyword', async () => {
  const s = await seed();
  const res = await runDay(s, '2026-11-14', async () => { throw new Error('ECONNRESET'); });
  assert.equal(res.errors, 0);
  const row = await one('SELECT url, position FROM rank_runs WHERE project_id = ? LIMIT 1', [s.projectId]);
  assert.equal(row.url, null);
  assert.equal(row.position, 5);
});

test('a Location on a Google country page or on another site is refused: our position and site stay, no page is claimed', async () => {
  for (const location of ['https://www.google.co.uk/sorry/index?continue=x', 'https://consent.google.de/ml?continue=x', 'https://other-roofer.com/commercial/']) {
    await resetTables(); clearGotoCache();
    const s = await seed();
    await runDay(s, '2026-11-14', async () => ({ status: 302, headers: new Headers({ location }) }));
    const rows = await q('SELECT position, url, serp_features FROM rank_runs WHERE project_id = ?', [s.projectId]);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.position, 5, `${location}: our hit is still found`);
      assert.equal(row.url, null, location);
      assert.equal(pj(row.serp_features).site_url, 'https://legacyservices.example/');
    }
  }
});
