// Batch T (2026-10-02 fix plan): $0 tabs re-cut from stored data. Position Tracking share of voice per
// competitor (E17), competitor discovery with watchlist links (E142), AI tab (E18), branded vs non-branded split
// (E145); Advertising Research Pages + Subdomains tabs (E161); Ads Launch UTM builder (E100); Brand Performance
// report template (E165). No paid call: every dfs here throws if called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const rt = await import('../src/engines/ranktrack.js');
const ads = await import('../src/tools/ads.js');
const reports = await import('../src/tools/reports.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const noPaid = { call: async () => { throw new Error('no paid call expected'); }, isConfigured: () => true, items: () => [] };
const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const top = (domains) => JSON.stringify(domains.map((d, i) => ({ rank: i + 1, domain: d, url: `https://${d}/` })));

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t-t", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond KY")', [ws.insertId]);
  const project = await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
  const mk = async (keyword, vol) => (await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, ?, 1017874, "desktop", ?)', [project.id, keyword, vol])).insertId;
  const k1 = await mk('roof repair richmond ky', 1000);
  const k2 = await mk('Acme Roofing reviews', 100);
  const k3 = await mk('metal roof richmond', null);
  const run = (kid, kw, pos, doms) => q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, url, serp_features, top10, cost_usd) VALUES (?, ?, ?, ?, 1017874, "desktop", ?, ?, ?, ?, 0)', [project.id, day(0), kid, kw, pos, pos ? 'https://acmeroofing.example/' : null, JSON.stringify({ ai_overview: kid === k1 }), top(doms)]);
  await run(k1, 'roof repair richmond ky', 2, ['rival.example', 'acmeroofing.example', 'other.example']);
  await run(k2, 'Acme Roofing reviews', 1, ['acmeroofing.example', 'rival.example']);
  await run(k3, 'metal roof richmond', null, ['rival.example']);
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, "other.example")', [project.id]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project };
}
const ctx = ({ workspace, project }, input = {}) => ({ req: { query: {}, method: 'GET' }, user: { id: 1, role: 'owner' }, workspace, plan: PLANS.internal, project, projects: [project], input: { domain: project.domain, keyword: '', competitors: [], location: project.location_code, device: 'desktop', date: '30d', tab: '', run: false, ...input }, dfs: noPaid });

test('shareOfVoice and brand split are exact on hand-computed fixtures', () => {
  const vol = new Map([[1, 1000], [2, 100], [3, null]]);
  const runs = [{ keyword_id: 1, top10: top(['rival.example', 'acmeroofing.example', 'other.example']) }, { keyword_id: 2, top10: top(['acmeroofing.example', 'rival.example']) }, { keyword_id: 3, top10: top(['rival.example']) }];
  const s = rt.shareOfVoice(runs, vol);
  // k1: rival 280, us 150, other 110 ; k2: us 28, rival 15 ; total 583
  assert.equal(s.total, 583);
  assert.equal(s.byDomain.get('rival.example').sov, Math.round((295 / 583) * 1000) / 10);
  assert.equal(s.byDomain.get('acmeroofing.example').clicks, 178);
  assert.equal(s.noVolume, 1);
  const tokens = rt.brandTokens({ name: 'Acme Roofing (CRR)', domain: 'acmeroofing.example' });
  assert.ok(tokens.includes('Acme Roofing') && tokens.includes('Acme Roofing'));
  assert.equal(rt.isBranded('Acme Roofing reviews', tokens), true);
  assert.equal(rt.isBranded('Acme Roofing', tokens), true);
  assert.equal(rt.isBranded('roof repair richmond ky', tokens), false, 'generic words alone are not the brand');
  assert.equal(rt.isBranded('Acme Property Group', rt.brandTokens({ name: 'Acme Property Group', domain: 'acmeproperty.example' })), true);
  assert.equal(rt.isBranded('realty near me', rt.brandTokens({ name: 'Acme Property Group', domain: 'acmeproperty.example' })), false);
});

test('Position Tracking: competitors tab has share of voice and discovery links; overview shows branded / non-branded', async () => {
  const s = await seed();
  const get = (input) => getTool('seo/position-tracking').handler(ctx(s, input));
  const ov = await get({});
  const split = ov.kpis.find((k) => k.label === 'Branded / non-branded');
  // branded: k2 100 x CTR(1) 0.28 = 28 ; non-branded: k1 1000 x CTR(2) 0.15 = 150, k3 no volume
  assert.equal(split.value, '28 / 150');
  const comp = await get({ tab: 'competitors' });
  const t = comp.tables.find((x) => /Competitors discovered/.test(x.title));
  assert.ok(t.columns.some((c) => c.key === 'sov'));
  const rival = t.rows.find((r) => r.domain === 'rival.example');
  assert.equal(rival.sov, Math.round((295 / 583) * 1000) / 10);
  assert.equal(rival.watch, 'add to watchlist');
  assert.match(rival.watchHref, /competitor-monitoring\?project=\d+&add=rival\.example/);
  assert.equal(t.rows.find((r) => r.domain === 'other.example').watch, 'watching');
  assert.equal(t.rows.find((r) => r.domain === 'acmeroofing.example').watch, '');
});

test('Position Tracking AI tab reads stored ai_runs at $0; empty state points to Prompt Tracking', async () => {
  const s = await seed();
  const get = (input) => getTool('seo/position-tracking').handler(ctx(s, input));
  let ai = await get({ tab: 'ai' });
  assert.equal(ai.state, 'empty');
  assert.match(ai.actions[0].href, /\/ai\/prompt-tracking/);
  await q('INSERT INTO ai_runs (project_id, engine, prompt, answer, mentions_brand, mentions_domain) VALUES (?, "chatgpt", "best roofer richmond ky", "a", 1, 0), (?, "gemini", "best roofer richmond ky", "b", 0, 1), (?, "chatgpt", "flat roof repair", "c", 0, 0)', [s.project.id, s.project.id, s.project.id]);
  ai = await get({ tab: 'ai' });
  assert.ok(ai.tabs.some((t) => t.key === 'ai'));
  const row = ai.tables[0].rows.find((r) => r.prompt === 'best roofer richmond ky');
  assert.deepEqual([row.answers, row.brandPct, row.domainPct, row.engines], [2, 50, 50, 'chatgpt, gemini']);
  assert.equal(ai.kpis[1].value, '33.3%');
  assert.equal(ai.kpis[3].value, 1, 'AI Overview present in 1 of the latest tracked SERPs');
});

test('Discovery link pre-fills the Competitor Monitoring form', async () => {
  const s = await seed();
  const vm = await getTool('traffic/competitor-monitoring').handler({ ...ctx(s), req: { query: { add: 'Rival.Example' } }, dfs: { ...noPaid, isConfigured: () => false } });
  assert.equal(vm.extra?.prefill, 'rival.example');
});

test('Advertising Research Pages / Subdomains tabs group the stored paid keywords; UTM builder is exact', async () => {
  const s = await seed();
  const meta = { domain: 'rival.example', location: 1017874, paidKw: [
    { keyword: 'roof repair', volume: 1000, cpc: 12, position: 1, url: 'https://rival.example/roof-repair?gclid=x' },
    { keyword: 'roof leak repair', volume: 500, cpc: 8, position: 3, url: 'https://rival.example/roof-repair' },
    { keyword: 'gutters', volume: 300, cpc: 4, position: 2, url: 'https://www.gutters.rival.example/' },
  ], ads: [], checked: [], cost: 0.03, cached: false };
  await q('INSERT INTO ads_history (workspace_id, project_id, kind, domain, location_code, paid_keywords, ads_captured, cost, cached, meta) VALUES (?, ?, "search", "rival.example", 1017874, 3, 0, 0.03, 0, ?)', [s.workspace.id, s.project.id, JSON.stringify(meta)]);
  const base = { ...ctx(s, { domain: 'rival.example', location: 1017874 }) };
  const pages = await getTool('ads/advertising-research').handler({ ...base, input: { ...base.input, tab: 'pages' } });
  assert.ok(pages.tabs.some((t) => t.key === 'pages') && pages.tabs.some((t) => t.key === 'subdomains'));
  assert.deepEqual(pages.tables[0].rows.map((r) => [r.key, r.keywords, r.volume, r.avgCpc, r.bestPos]), [['https://rival.example/roof-repair', 2, 1500, 10, 1], ['https://www.gutters.rival.example/', 1, 300, 4, 2]]);
  const subs = await getTool('ads/advertising-research').handler({ ...base, input: { ...base.input, tab: 'subdomains' } });
  assert.deepEqual(subs.tables[0].rows.map((r) => r.key), ['rival.example', 'gutters.rival.example']);
  assert.equal(ads.buildUtm({ url: 'https://acmeroofing.example/roof-repair?x=1', source: 'Google', medium: 'cpc', campaign: 'Spring Roof Repair', term: '{keyword}' }), 'https://acmeroofing.example/roof-repair?x=1&utm_source=google&utm_medium=cpc&utm_campaign=spring_roof_repair&utm_term=%7Bkeyword%7D');
  assert.equal(ads.buildUtm({ url: 'javascript:alert(1)', source: 'x' }), null);
  const la = await getTool('ads/launch-assistant').handler({ ...base, req: { query: { utm_url: 'https://acmeroofing.example/', utm_campaign: 'fall' } } });
  const utm = la.tables.find((x) => /UTM builder/.test(x.title));
  assert.equal(utm.rows.find((r) => r.field === 'Tagged URL').value, 'https://acmeroofing.example/?utm_source=google&utm_medium=cpc&utm_campaign=fall');
});

test('Brand Performance (AI) report template lists only registered widgets that render without a paid call', async () => {
  const s = await seed();
  const t = reports.TEMPLATES.find((x) => x.key === 'ai-brand');
  assert.ok(t);
  for (const w of t.widgets) {
    const tool = getTool(w);
    assert.ok(tool, `${w} registered`);
    const vm = await tool.handler(ctx(s));
    assert.ok(vm && typeof vm.state === 'string', w);
  }
});
