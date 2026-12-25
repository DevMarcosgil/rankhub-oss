// Lane 4: Traffic small-site note (G55), AI traffic insights (G52), stored market (G51), competitor sitemap
// diff (G53), Ads copies on money keywords (G57), merchant/PLA location mapping (G59). No paid or live calls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
const ADV = { user: { ui_mode: 'advanced' } }; // price text is shown to Advanced mode, owners and API callers

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
await import('../src/tools/index.js');
const traffic = await import('../src/tools/traffic.js');
const ads = await import('../src/tools/ads.js');
const sitemaps = await import('../src/jobs/competitor_sitemaps.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed(location = 2840) {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-l4", "pro")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", ?)', [ws.insertId, location]);
  return { workspace: { id: ws.insertId, plan: 'pro' }, project: { id: pr.insertId, name: 'CRR', domain: 'acmeroofing.example', location_code: location } };
}

function fakeDfs(responder) {
  const calls = [];
  return {
    calls,
    call: async (endpoint, task, opts = {}) => {
      calls.push({ endpoint, task, opts });
      const r = await responder(endpoint, task);
      return { result: r.result ?? [], cost: r.cost ?? 0.02, cached: false, fetchedAt: new Date(), task, raw: r.raw ?? { tasks: [{ id: 'task-1', result: r.result ?? [] }] } };
    },
    items: (res) => res?.result?.[0]?.items || [],
    isConfigured: () => true,
  };
}
const bulkItems = (targets, etvOf) => ({ result: [{ items: targets.map((t) => ({ target: t, metrics: { organic: { etv: etvOf(t), count: 10 }, paid: { etv: 0, count: 0 } } })) }] });

test('G55 + G52: overview carries the small-site note; traffic insights are gated on the key and fed only page figures', async () => {
  const { workspace, project } = await seed();
  const dfs = fakeDfs((e, t) => bulkItems(t.targets, () => 120));
  const base = { workspace, project, plan: PLANS.pro, dfs, input: { domain: project.domain, location: 2840, date: '30d', competitors: [] } };
  const savedKey = config.anthropicKey;
  try {
    config.anthropicKey = '';
    let vm = await getTool('traffic/overview').handler({ ...base, req: { auth: ADV, query: {} } });
    assert.equal(vm.state, 'ok');
    assert.equal(vm.charts[0].note, traffic.SMALL_SITE_HINT);
    assert.match(vm.charts[0].note, /panel threshold/);
    assert.match(vm.kpis[0].sub, /small site/);
    assert.equal(vm.smallSite, true);
    assert.match(vm.computed, /our own cut-off/);
    assert.ok(vm.actions.some((a) => /needs Claude key/.test(a.label) && /insights=1/.test(a.href)));
    vm = await getTool('traffic/overview').handler({ ...base, req: { auth: ADV, query: { insights: '1' } } });
    assert.equal(vm.view, 'traffic-insights');
    assert.equal(vm.extra.insights.text, null);
    assert.match(vm.extra.insights.needs.envVar, /ANTHROPIC_API_KEY/);

    let sent = null;
    traffic.deps.claude = async ({ user, system }) => { sent = { user, system }; return { text: 'Estimated organic traffic is 120 visits a month.', model: 'fake' }; };
    vm = await getTool('traffic/overview').handler({ ...base, req: { auth: ADV, query: { insights: '1' } } });
    assert.equal(vm.extra.insights.text, 'Estimated organic traffic is 120 visits a month.');
    assert.match(sent.user, /Est\. organic traffic \/ mo: 120/);
    assert.match(sent.system, /ONLY numbers that appear/);
    // a Labs miss also carries the note
    const empty = await getTool('traffic/overview').handler({ ...base, dfs: fakeDfs(() => ({ result: [{ items: [] }] })), req: { auth: ADV, query: {} } });
    assert.match(empty.message, /panel threshold/);
  } finally { config.anthropicKey = savedKey; traffic.deps.claude = undefined; }
});

test('G51: market summary and growth quadrant formulas', () => {
  const s = traffic.marketSummary([{ domain: 'a', etv: 600 }, { domain: 'b', etv: 300 }, { domain: 'c', etv: 100 }, { domain: 'd', etv: null }]);
  assert.equal(s.players, 3);
  assert.equal(s.top1, 60);
  assert.equal(s.top3, 100);
  assert.equal(s.hhi, 4600); // 60^2 + 30^2 + 10^2
  assert.equal(s.structure, 'concentrated');
  assert.equal(traffic.marketSummary([]).hhi, null);
  const g = traffic.growthQuadrant([{ domain: 'a', etv: 600, growth: 10 }, { domain: 'b', etv: 300, growth: -5 }, { domain: 'c', etv: 100, growth: 20 }, { domain: 'd', etv: 50, growth: null }]);
  assert.equal(g.medianEtv, 300);
  const q = Object.fromEntries(g.points.map((p) => [p.domain, p.quadrant]));
  assert.deepEqual(q, { a: 'large and growing', b: 'large and shrinking', c: 'small and growing', d: 'needs two months' });
});

test('G51: market overview reads the stored market at $0; the priced Run stores this month for the watched set', async () => {
  const { workspace, project } = await seed(1017874);
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, "rival.com"), (?, "other.com")', [project.id, project.id]);
  const prev = traffic.prevMonthKey();
  await q('INSERT INTO competitor_snapshots (project_id, domain, month, organic_etv) VALUES (?, "acmeroofing.example", ?, 100), (?, "rival.com", ?, 1000), (?, "other.com", ?, 400)', [project.id, prev, project.id, prev, project.id, prev]);
  const etv = { 'acmeroofing.example': 150, 'rival.com': 900, 'other.com': 500 };
  const dfs = fakeDfs((e, t) => (e.includes('competitors_domain') ? { result: [{ items: [] }] } : bulkItems(t.targets, (d) => etv[d] ?? 10)));
  const ctx = (query) => ({ workspace, project, plan: PLANS.pro, dfs, input: { domain: project.domain, location: 1017874, competitors: [], run: query.run === '1' }, req: { auth: ADV, query } });

  let vm = await getTool('traffic/market-overview').handler(ctx({}));
  const storedBulk = () => dfs.calls.filter((c) => c.endpoint.includes('bulk_traffic') && c.task.targets.length === 3);
  assert.equal(storedBulk().length, 0, 'no paid call for the stored market without Run');
  const run = vm.actions.find((a) => /Run market snapshot/.test(a.label));
  assert.match(run.label, /about \$0\.02/);
  const tbl = vm.tables.find((t) => /Market summary and growth quadrant/.test(t.title));
  assert.ok(tbl.rows.every((r) => r.quadrant === 'needs two months'), 'one stored month: no growth yet');
  assert.ok(!vm.charts.some((c) => c.id === 'quad'));

  vm = await getTool('traffic/market-overview').handler(ctx({ run: '1', action: 'market' }));
  assert.equal(storedBulk().length, 1);
  assert.equal(storedBulk()[0].task.location_code, 2840, 'city project mapped to the country for Labs');
  assert.match(vm.flash, /Market snapshot stored/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM competitor_snapshots WHERE month = ?', [traffic.monthKey()])).n), 3);
  const t2 = vm.tables.find((t) => /Market summary and growth quadrant/.test(t.title));
  const rival = t2.rows.find((r) => r.domain === 'rival.com');
  assert.equal(rival.growth, -10);
  assert.equal(rival.quadrant, 'large and shrinking');
  assert.equal(t2.rows.find((r) => r.domain === 'acmeroofing.example').growth, 50);
  const quad = vm.charts.find((c) => c.id === 'quad');
  assert.equal(quad.type, 'scatter');
  assert.equal(quad.datasets.length, 3);
  assert.deepEqual(quad.datasets.find((d) => d.label === 'rival.com').data[0], { x: 900, y: -10 });
  assert.ok(vm.kpis.some((k) => k.label === 'Concentration (HHI)' && k.value === 4506)); // shares 58.1, 32.3, 9.7 of 1550
  assert.match(vm.computed, /HHI = sum of squared % shares/);
});

test('G53: sitemap parsing, baseline then new-URL alerts, shown on Competitor Monitoring; no paid call', async () => {
  const xmlIndex = '<?xml version="1.0"?><sitemapindex><sitemap><loc>https://rival.com/page-sitemap.xml</loc></sitemap><sitemap><loc>https://rival.com/post-sitemap.xml</loc></sitemap><sitemap><loc>https://evil.example/x.xml</loc></sitemap></sitemapindex>';
  let posts = ['https://rival.com/first-post/'];
  const pagesXml = '<urlset><url><loc>https://rival.com/</loc><lastmod>2026-09-01</lastmod></url><url><loc>https://rival.com/services/roof-repair</loc></url><url><loc>https://other.com/not-ours</loc></url></urlset>';
  const seen = [];
  const fetch = async (url) => {
    seen.push(url);
    const body = url.endsWith('/robots.txt') ? 'User-agent: *\nSitemap: https://rival.com/sitemap_index.xml\n' : url.endsWith('sitemap_index.xml') ? xmlIndex : url.endsWith('page-sitemap.xml') ? pagesXml : url.endsWith('post-sitemap.xml') ? `<urlset>${posts.map((p) => `<url><loc>${p}</loc></url>`).join('')}</urlset>` : null;
    return { status: body == null ? 404 : 200, url, redirected: false, headers: { get: () => null }, text: async () => body || 'not found' };
  };
  const parsed = sitemaps.parseSitemap('<urlset><url><loc><![CDATA[https://a.com/x?y=1&amp;z=2]]></loc><lastmod>2026-01-02</lastmod></url></urlset>');
  assert.deepEqual(parsed.urls, [{ loc: 'https://a.com/x?y=1&z=2', lastmod: '2026-01-02' }]);
  assert.equal(sitemaps.classify('https://a.com/blog/new-roof'), 'post');
  assert.equal(sitemaps.classify('https://a.com/2026/09/storm'), 'post');
  assert.equal(sitemaps.classify('https://a.com/services/tpo'), 'page');
  assert.equal(sitemaps.classify('https://a.com/anything', 'https://a.com/post-sitemap.xml'), 'post');
  assert.equal(sitemaps.nextWeekly(new Date('2026-10-01T10:00:00Z')).toISOString(), '2026-10-05T04:00:00.000Z');

  const { workspace, project } = await seed();
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, "rival.com")', [project.id]);
  let r = await sitemaps.diffDomain(project.id, 'rival.com', { fetch });
  assert.equal(r.baseline, true);
  assert.equal(r.urls, 3, 'off-site URLs and off-site sitemaps are ignored');
  assert.equal(r.newUrls, 0);
  assert.ok(!seen.some((u) => u.includes('evil.example')));
  posts = ['https://rival.com/first-post/', 'https://rival.com/second-post/'];
  r = await sitemaps.diffDomain(project.id, 'rival.com', { fetch });
  assert.equal(r.newUrls, 1);
  const alert = await one('SELECT url, kind, baseline FROM competitor_pages WHERE baseline = 0');
  assert.deepEqual({ ...alert }, { url: 'https://rival.com/second-post/', kind: 'post', baseline: 0 });

  const dfs = fakeDfs((e, t) => bulkItems(t.targets, () => 100));
  const vm = await getTool('traffic/competitor-monitoring').handler({ workspace, project, plan: PLANS.pro, dfs, input: { run: false }, req: { auth: ADV, query: {} } });
  const t = vm.tables.find((x) => /New pages and posts/.test(x.title));
  assert.equal(t.rows.length, 1);
  assert.equal(t.rows[0].kind, 'post');
  assert.ok(vm.kpis.some((k) => k.label === 'New pages / posts (30 days)' && k.value === 1));
  assert.ok(dfs.calls.every((c) => !c.endpoint.includes('sitemap')));
  assert.ok(await one('SELECT id FROM jobs WHERE type = "competitor_sitemaps" AND state = "queued"'), 'weekly job queued from the page');

  // no sitemap at all: recorded as a problem, never as zero new pages silently
  const none = await sitemaps.diffDomain(project.id, 'nosite.com', { fetch: async (url) => ({ status: 404, url, headers: { get: () => null }, text: async () => '' }) });
  assert.match(none.error, /HTTP 404|no sitemap/);
});

test('G57: Ads copies on money keywords are priced first, use the project location, store a run and re-read at $0', async () => {
  const { workspace, project } = await seed(1017874);
  await q('INSERT INTO keywords (project_id, keyword, cpc, volume, tags) VALUES (?, "roof repair richmond ky", 12.5, 90, "money"), (?, "roofing contractor", 20, 500, NULL), (?, "tpo roof", 8, 40, "money, local")', [project.id, project.id, project.id]);
  const mk = await ads.moneyKeywords(project.id);
  assert.equal(mk.tagged, true);
  assert.deepEqual(mk.list.map((k) => k.keyword), ['roof repair richmond ky', 'tpo roof']);
  const dfs = fakeDfs(() => ({ result: [{ items: [{ type: 'paid', rank_group: 1, domain: 'rival.com', title: 'Rival roofing', description: 'Free estimates', url: 'https://rival.com' }, { type: 'organic', rank_group: 1, domain: 'x.com' }] }], cost: 0.003 }));
  const get = (query) => getTool('ads/advertising-research').handler({ workspace, project, plan: PLANS.pro, dfs, input: { domain: project.domain, location: 1017874, run: query.run === '1', tab: 'money' }, req: { auth: ADV, query } });
  let vm = await get({});
  assert.equal(vm.state, 'empty');
  assert.equal(dfs.calls.length, 0, 'priced first');
  assert.match(vm.actions[0].label, /Run \(about \$0\.006\)/);
  vm = await get({ run: '1', action: 'money' });
  assert.equal(dfs.calls.length, 2);
  assert.ok(dfs.calls.every((c) => c.endpoint === 'serp/google/organic/live/advanced' && c.task.location_code === 1017874), 'SERP keeps the city');
  assert.equal(vm.tables[0].rows.length, 2);
  assert.equal(vm.tables[0].rows[0].domain, 'rival.com');
  const row = await one('SELECT kind, ads_captured, paid_keywords FROM ads_history');
  assert.deepEqual({ ...row }, { kind: 'copies', ads_captured: 2, paid_keywords: 2 });
  vm = await get({});
  assert.equal(dfs.calls.length, 2, 'stored run read at $0');
  assert.match(vm.message, /read for free/);
  assert.ok(vm.tabs.some((t) => t.key === 'money'));
});

test('G59: the PLA merchant task gets a country code when the project is city-level', async () => {
  assert.equal(ads.merchantLocation(1017874), 2840);
  assert.equal(ads.merchantLocation(21150), 2840);
  assert.equal(ads.merchantLocation(2840), 2840);
  const { workspace, project } = await seed(1017874);
  const dfs = fakeDfs(() => ({ result: [], cost: 0.003 }));
  const vm = await getTool('ads/pla-research').handler({ workspace, project, plan: PLANS.pro, dfs, input: { keyword: 'metal roofing panels', location: 1017874, run: true, tab: '' }, req: { query: { action: 'fetch' } } });
  assert.equal(dfs.calls.length, 1);
  assert.equal(dfs.calls[0].endpoint, 'merchant/google/products/task_post');
  assert.equal(dfs.calls[0].task.location_code, 2840);
  assert.match(vm.computed, /country-level location/);
});
