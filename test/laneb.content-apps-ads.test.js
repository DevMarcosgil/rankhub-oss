import { grantTestApps } from './helpers.js';
import { browserRequest } from './helpers.js';
// Lane B: shared print/CSV on every tool page, Topic Finder cards + mind-map, Apps collections, dedicated Ads history table.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
const { getTool, registeredKeys, registerTool } = await import('../src/tools/registry.js');
const { mindMapSvg } = await import('../src/util/mindmap.js');
const { allTools } = await import('../src/ia.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'b@example.com', password: 'longenough123', name: 'B', workspace: 'B Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'Acme Roofing', location_code: '2840' } });
  const project = await one('SELECT * FROM projects');
  const workspace = await one('SELECT * FROM workspaces');
  return { cookie, project, workspace };
}

function fakeDfs(responder) {
  const calls = [];
  return {
    calls,
    call: async (endpoint, task) => {
      calls.push({ endpoint, task });
      const r = await responder(endpoint, task);
      return { result: r.result ?? [], cost: r.cost ?? 0.02, cached: false, fetchedAt: new Date(), task, raw: {} };
    },
    items: (res) => res?.result?.[0]?.items || [],
    isConfigured: () => true,
  };
}

const ctx = ({ workspace, project }, input = {}, query = {}, dfs = fakeDfs(() => ({}))) => ({
  req: { query, auth: { user: { ui_mode: 'advanced' } } }, user: { id: 1, role: 'owner' }, workspace, plan: PLANS.internal, project, projects: [project],
  input: { domain: project.domain, keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', prompt: '', run: false, tab: '', ...input }, dfs, log: console,
});

test('mind-map SVG: root, cluster nodes and leaves, all escaped', () => {
  const svg = mindMapSvg('roof <repair>', [
    { head: 'flat', volume: 1200, keywords: [{ keyword: 'flat roof repair' }, { keyword: 'flat roof "cost"' }] },
    { head: 'leak', volume: 800, keywords: [{ keyword: 'roof leak' }] },
  ]);
  assert.match(svg, /^<svg class="mindmap"/);
  assert.match(svg, /roof &lt;repair&gt;/);
  assert.match(svg, /flat roof &quot;cost&quot;/);
  assert.equal((svg.match(/class="mm-node"/g) || []).length, 2);
  assert.equal((svg.match(/class="mm-leaf"/g) || []).length, 3);
  assert.doesNotMatch(svg, /<repair>/);
});

test('topic-finder: priced first without Run, then cards + mind-map from one Labs call', async () => {
  const s = await signup();
  const dfs = fakeDfs(() => ({ result: [{ items: [
    { keyword: 'flat roof repair', keyword_info: { search_volume: 900, cpc: 4.1, competition_level: 'HIGH' }, keyword_properties: { keyword_difficulty: 30 }, search_intent_info: { main_intent: 'commercial' } },
    { keyword: 'how to fix a flat roof leak', keyword_info: { search_volume: 500 } },
    { keyword: 'roof leak repair cost', keyword_info: { search_volume: 300 } },
  ] }] }));
  const pre = await getTool('content/topic-finder').handler(ctx(s, { keyword: 'roof repair' }, {}, dfs));
  assert.equal(pre.state, 'empty');
  assert.match(pre.message, /\$0\.02/);
  assert.equal(dfs.calls.length, 0, 'no paid call without Run');
  const vm = await getTool('content/topic-finder').handler(ctx(s, { keyword: 'roof repair', run: true }, {}, dfs));
  assert.equal(dfs.calls.length, 1);
  assert.equal(vm.view, 'content-topic-finder');
  assert.ok(vm.extra.cards.length >= 1);
  assert.match(vm.extra.svg, /<svg class="mindmap"/);
  assert.match(vm.extra.cards[0].brief, /^\/content\/brief-generator\?keyword=/);
  // through the app (no Run, so no network): the priced-first page renders
  const page = await app.inject({ method: 'GET', url: `/content/topic-finder?keyword=roof+repair&project=${s.project.id}`, headers: { cookie: s.cookie } });
  assert.equal(page.statusCode, 200);
  // render the cards view for real: swap the handler for one that returns the run result above
  const orig = getTool('content/topic-finder');
  registerTool('content/topic-finder', async () => vm, orig.meta);
  try {
    const html = await app.inject({ method: 'GET', url: `/content/topic-finder?keyword=roof+repair&project=${s.project.id}`, headers: { cookie: s.cookie } });
    assert.equal(html.statusCode, 200);
    assert.match(html.body, /class="topic-card"/);
    assert.match(html.body, /<svg class="mindmap"/);
    assert.match(html.body, /Generate brief/);
    const printed = await app.inject({ method: 'GET', url: `/content/topic-finder?keyword=roof+repair&format=print&project=${s.project.id}`, headers: { cookie: s.cookie } });
    assert.doesNotMatch(printed.body, /Generate brief/);
  } finally { registerTool('content/topic-finder', orig.handler, orig.meta); }
});

test('every registered tool page renders in print mode; CSV export exists wherever a table does (G4)', async () => {
  const s = await signup();
  // A Free signup has SEO only. Exercise every app without lifting internal-only restrictions.
  await grantTestApps(s.workspace.id, ['crm', 'field', 'concierge', 'books', 'pm']);
  const seen = { print: 0, csv: 0 };
  for (const t of allTools()) {
    const url = `/${t.toolkit}/${t.slug}`;
    // SaaS: internal business pages (discoveries, agents, playbook, assets; 2026-11-01 Listing photos, one company's photo service) are fenced from customer workspaces.
    if (/^\/(reports\/discoveries|apps\/(agents|playbook)|assets\/|pm\/listing-photos$)/.test(url)) { const f = await app.inject({ method: 'GET', url: `${url}?format=print&project=${s.project.id}`, headers: { cookie: s.cookie } }); assert.equal(f.statusCode, 403, `fenced ${url}`); continue; }
    const p = await app.inject({ method: 'GET', url: `${url}?format=print&project=${s.project.id}`, headers: { cookie: s.cookie } });
    assert.equal(p.statusCode, 200, `print ${url}`);
    assert.match(p.body, /Save as PDF/, `print button ${url}`);
    assert.match(p.body, /print-foot/, `print footer ${url}`);
    seen.print++;
    const c = await app.inject({ method: 'GET', url: `${url}?format=csv&table=0&project=${s.project.id}`, headers: { cookie: s.cookie } });
    assert.ok([200, 404].includes(c.statusCode), `csv ${url} -> ${c.statusCode}`);
    if (c.statusCode === 200) { assert.match(c.headers['content-type'], /text\/csv/); seen.csv++; }
  }
  assert.ok(seen.print >= 80);
  assert.ok(seen.csv >= 10);
  assert.ok(registeredKeys().length >= 80);
});

test('print layout carries the white-label header for a white-label plan', async () => {
  const s = await signup();
  await q('UPDATE workspaces SET plan = "agency", settings = ? WHERE id = ?', [JSON.stringify({ brandColor: '#123456', logoUrl: 'https://cdn.example.com/logo.png' }), s.workspace.id]);
  const p = await app.inject({ method: 'GET', url: `/seo/dashboard?format=print&project=${s.project.id}`, headers: { cookie: s.cookie } });
  assert.equal(p.statusCode, 200);
  assert.match(p.body, /cdn\.example\.com\/logo\.png/);
  assert.match(p.body, /#123456/);
  assert.doesNotMatch(p.body, /Prepared with/);
});

test('apps store: collections filter the cards; tabs carry counts', async () => {
  const s = await signup();
  const all = await getTool('apps/store').handler(ctx(s, {}, {}));
  assert.equal(all.extra.cards.length, 7);
  assert.deepEqual(all.tabs.map((t) => t.key), ['all', 'research', 'guides', 'connections', 'widgets']);
  const widgets = await getTool('apps/store').handler(ctx(s, { tab: 'widgets' }, {}));
  assert.deepEqual(widgets.extra.cards.map((c) => c.key).sort(), ['rank-widget', 'review-widget']);
  const page = await app.inject({ method: 'GET', url: `/apps/store?tab=research&project=${s.project.id}`, headers: { cookie: s.cookie } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /SERP Gap Analyzer/);
  assert.doesNotMatch(page.body, /Review Widget/);
});

test('ads history: a run is stored in ads_history (not content_docs) and the history tab reads it', async () => {
  const s = await signup();
  const dfs = fakeDfs((ep) => {
    if (ep.includes('ranked_keywords')) return { result: [{ items: [{ keyword_data: { keyword: 'roof repair', keyword_info: { search_volume: 900, cpc: 3 } }, ranked_serp_element: { serp_item: { rank_group: 1, title: 'Acme Roofing', url: 'https://acmeroofing.example' } } }] }] };
    return { result: [{ items: [{ type: 'paid', rank_group: 1, domain: 'rival.com', title: 'Rival Roofing', description: 'Fast quotes', url: 'https://rival.com' }] }] };
  });
  const run = await getTool('ads/advertising-research').handler(ctx(s, { run: true, domain: 'acmeroofing.example' }, { action: 'run', serps: '1' }, dfs));
  assert.equal(run.state, 'ok');
  const row = await one('SELECT * FROM ads_history');
  assert.equal(row.domain, 'acmeroofing.example');
  assert.equal(row.kind, 'search');
  assert.equal(row.paid_keywords, 1);
  assert.equal(row.ads_captured, 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM content_docs WHERE kind = "ads-snap"')).n), 0);
  const hist = await getTool('ads/advertising-research').handler(ctx(s, { tab: 'history', domain: 'acmeroofing.example' }, {}, dfs));
  assert.equal(hist.tabs.some((t) => t.key === 'history'), true);
  assert.equal(hist.tables[0].rows[0].advertiser, 'rival.com');
  assert.equal(hist.tables[1].rows.length, 1);
  // no re-spend on read
  const calls = dfs.calls.length;
  await getTool('ads/advertising-research').handler(ctx(s, { tab: 'positions', domain: 'acmeroofing.example' }, {}, dfs));
  assert.equal(dfs.calls.length, calls);
});
