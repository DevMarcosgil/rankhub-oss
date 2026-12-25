import { priceHint, priceText, showPrices } from '../simple/prices.js';
// Apps toolkit (phase E): our own mini-apps on the same data.
//   serp-gap        - for a keyword list, which top-10 domains rank where we do not (SERP live regular, $0.002/keyword)
//   trending-topics - Google Trends explore for the project's top keywords ($0.01)
//   playbooks       - 17 guided, multi-step checklists that link into our tool pages with prefilled inputs
//   callrail        - connector card (needs CALLRAIL_API_KEY, not wired)
//   others          - 'planned', said plainly
import { registerTool } from './registry.js';
import { q } from '../db.js';

export const APPS = [
  { key: 'serp-gap', collection: 'research', title: 'SERP Gap Analyzer', blurb: 'For a keyword list: which domains sit in the top 10 where you do not.', status: 'ours', cost: 'cached 7 days' },
  { key: 'trending-topics', collection: 'research', title: 'Trending Topics', blurb: 'Google Trends interest over 12 months for your top keywords.', status: 'ours', cost: 'cached 7 days' },
  { key: 'playbooks', collection: 'guides', title: 'Playbooks', blurb: '17 guided flows (competitor moves, quick wins, content gaps, traffic drops...) that walk through our own tools in order.', status: 'ours', cost: 'free' },
  { key: 'callrail', collection: 'connections', title: 'CallRail', blurb: 'Call tracking numbers and call attribution next to rankings.', status: 'connect', cost: 'needs CALLRAIL_API_KEY (not wired yet)' },
  { key: 'review-widget', collection: 'widgets', title: 'Review Widget', blurb: 'Embed your latest Google reviews on any page.', status: 'planned', cost: '' },
  { key: 'rank-widget', collection: 'widgets', title: 'Ranking Widget', blurb: 'A public embed of a project\'s visibility trend.', status: 'planned', cost: '' },
  { key: 'lead-forms', collection: 'connections', title: 'Forms to GHL', blurb: 'Website form submissions straight into GoHighLevel.', status: 'planned', cost: '' },
];

export const COLLECTIONS = [
  { key: 'all', label: 'All apps' },
  { key: 'research', label: 'Research' },
  { key: 'guides', label: 'Guides' },
  { key: 'connections', label: 'Connections' },
  { key: 'widgets', label: 'Widgets' },
];

// Playbooks: shape only from the public use-case titles; every step is ours.
const P = (key, title, goal, steps) => ({ key, title, goal, steps });
export function playbooks(ctx = {}) {
  const pid = ctx.project ? `project=${ctx.project.id}` : '';
  const dom = ctx.project ? `domain=${encodeURIComponent(ctx.project.domain)}` : '';
  const comps = ctx.competitors?.length ? `&competitors=${encodeURIComponent(ctx.competitors.join(','))}` : '';
  const u = (path, extra = '') => `${path}?${[pid, extra].filter(Boolean).join('&')}`;
  return [
    P('competitor-moves', 'Monitor competitor moves', 'Know within a month when a competitor gains or loses ground.', [
      ['Add the competitor set to the watchlist', u('/traffic/competitor-monitoring')],
      ['Compare their keyword footprint with yours', u('/seo/compare-domains', `${dom}${comps}`)],
      ['Check what they rank for that you do not', u('/seo/keyword-gap', `${dom}${comps}`)],
      ['Turn on the daily mentions digest', u('/pr/alerts')],
    ]),
    P('paid-costs', 'Diagnose rising paid costs', 'Find which competitors and keywords push your CPCs up.', [
      ['See who is bidding on your terms', u('/ads/advertising-research', dom)],
      ['Check keyword CPC and intent for the affected terms', u('/seo/keyword-overview')],
      ['Rebalance: which paid terms you already rank for organically', u('/seo/organic-rankings', dom)],
    ]),
    P('quick-wins', 'Capture search quick wins', 'Pages on positions 4-20 that a small fix can move.', [
      ['List every keyword you rank for; sort by position 4-20', u('/seo/organic-rankings', dom)],
      ['Run the on-page check for each candidate page', u('/seo/on-page-checker')],
      ['Fix crawl issues on those pages', u('/seo/site-audit')],
      ['Track them daily', u('/seo/position-tracking')],
    ]),
    P('exec-report', 'Build executive SEO reports', 'One page a manager reads in two minutes.', [
      ['Start from the SEO monthly template', u('/reports/create', 'template=seo-monthly')],
      ['Add AI visibility if the brand is asked about in assistants', u('/ai/visibility')],
      ['Schedule it weekly', u('/reports/schedules')],
    ]),
    P('true-competitors', 'Uncover search competitors', 'Who actually competes for your keywords, not who you think does.', [
      ['Discover competitors by shared keywords', u('/traffic/market-overview', dom)],
      ['Check their authority and links', u('/seo/referring-domains', dom)],
      ['Add the real ones to the watchlist', u('/traffic/competitor-monitoring')],
    ]),
    P('competitor-growth', 'Break down competitor growth', 'Which pages and keywords drive a competitor\'s gains.', [
      ['Momentum across your space', u('/traffic/trending-websites', dom)],
      ['Their top pages by estimated traffic', u('/traffic/top-pages')],
      ['Their subfolders that grow', u('/traffic/subfolders-subdomains')],
    ]),
    P('content-gaps', 'Uncover content gap opportunities', 'Topics competitors cover that you do not.', [
      ['Keyword gap against the set', u('/seo/keyword-gap', `${dom}${comps}`)],
      ['Group the missing keywords into topics', u('/seo/keyword-strategy')],
      ['Brief the first three pieces', u('/content/brief-generator')],
    ]),
    P('paid-organic-balance', 'Balance paid and organic keyword portfolios', 'Stop paying for terms you already win, defend the ones you do not.', [
      ['Paid keywords seen for your domain', u('/ads/advertising-research', dom)],
      ['Organic positions for the same terms', u('/seo/organic-rankings', dom)],
      ['Tag overlaps in Position Tracking', u('/seo/position-tracking')],
    ]),
    P('refresh-pages', 'Refresh underperforming pages', 'Pages that lost traffic and what to do with each.', [
      ['Real page views (GA4) vs estimates', u('/traffic/top-pages')],
      ['Score a page against the top 10', u('/content/optimizer')],
      ['Rewrite or redirect: drafts from the optimizer', u('/content/article-generator')],
    ]),
    P('keyword-gaps', 'Close keyword gaps', 'A roadmap from gap to page.', [
      ['Keyword gap', u('/seo/keyword-gap', `${dom}${comps}`)],
      ['Prioritise by volume, KD and intent', u('/seo/keyword-magic-tool')],
      ['Plan pillar and subpages', u('/seo/keyword-strategy')],
    ]),
    P('product-visibility', 'Increase product page visibility', 'Demand-led pages ready for search and shopping surfaces.', [
      ['Demand for the product terms', u('/seo/keyword-overview')],
      ['Shopping results for the term', u('/ads/pla-research')],
      ['On-page check of the product page', u('/seo/on-page-checker')],
    ]),
    P('demand-trends', 'Spot search demand trends', 'Seasonality and rising queries before competitors act.', [
      ['Trending Topics for your top keywords', u('/apps/store', 'app=trending-topics')],
      ['Rising related keywords', u('/seo/keyword-magic-tool')],
      ['AI prompt demand for the same topics', u('/ai/prompt-research')],
    ]),
    P('serp-briefs', 'Create SERP-ready briefs', 'A brief that matches what already ranks.', [
      ['Topic research: subtopics and questions', u('/seo/topic-research')],
      ['SEO brief with terms and competitors', u('/content/brief-generator')],
      ['Writing assistant on the draft', u('/seo/writing-assistant')],
    ]),
    P('seo-strategy', 'Build an SEO strategy', 'From opportunities to a quarter plan.', [
      ['Domain overview: where you stand', u('/seo/domain-overview', dom)],
      ['Site audit: what blocks you', u('/seo/site-audit')],
      ['Keyword strategy: the plan', u('/seo/keyword-strategy')],
      ['Report to track it', u('/reports/create', 'template=seo-monthly')],
    ]),
    P('paid-strategy', 'Deconstruct competitor paid strategy', 'Their paid keywords, copy and landing pages.', [
      ['Paid keywords and ad copy for a competitor', u('/ads/advertising-research')],
      ['Their landing pages by traffic', u('/traffic/top-pages')],
      ['Draft your own variants', u('/ads/ads-agent')],
    ]),
    P('traffic-drops', 'Diagnose organic traffic drops', 'Trace a drop to pages, keywords or a Google update.', [
      ['Daily trend (GA4) to date the drop', u('/traffic/daily-trends')],
      ['Sensor: was the SERP volatile that week', u('/seo/sensor')],
      ['Keywords that moved in Position Tracking', u('/seo/position-tracking')],
      ['Crawl issues introduced since', u('/seo/site-audit')],
    ]),
    P('market-landscape', 'Map the market landscape', 'Demand, competitor structure and traffic share.', [
      ['Market overview: the set and shares', u('/traffic/market-overview', dom)],
      ['Bulk analysis of every player you know', u('/traffic/bulk-analysis')],
      ['Keyword Magic Tool for the category head terms', u('/seo/keyword-magic-tool')],
    ]),
  ];
}

async function serpGap({ project, input, dfs, req }) {
  const raw = String(req?.query?.keywords || '');
  let list = raw.split(/\r?\n|,/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length && project) list = (await q('SELECT keyword FROM keywords WHERE project_id = ? ORDER BY volume DESC LIMIT 10', [project.id])).map((k) => k.keyword);
  list = [...new Set(list)].slice(0, 20);
  const base = { app: 'serp-gap', keywords: list, raw };
  if (!list.length) return { state: 'empty', message: 'Enter keywords (or add tracked keywords to the project).', extra: base };
  if (!dfs.isConfigured()) return { state: 'needs', message: 'SERP Gap reads live Google results through DataForSEO.', needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' }, extra: base };
  if (!req?.query?.run) return { state: 'empty', message: `${list.length} keyword(s) ready. Press Run${priceHint(list.length * 0.002, req.auth, { bare: true, sep: ':' })} (cached 7 days).`, extra: base };
  const domains = {};
  let cost = 0;
  let cached = true;
  const ours = project?.domain || input.domain;
  const perKeyword = [];
  for (const kw of list) {
    const res = await dfs.call('serp/google/organic/live/regular', { keyword: kw, location_code: input.location, language_code: 'en', depth: 10 }, { ttlDays: 7 });
    cost += res.cost || 0; cached = cached && res.cached;
    const items = dfs.items(res).filter((it) => it.type === 'organic');
    // A goto-wrapped result with no known site has domain null (D-473); it is not a competitor called "".
    const top = items.slice(0, 10).map((it) => ({ domain: String(it.domain || '').replace(/^www\./, ''), pos: it.rank_group })).filter((t) => t.domain);
    perKeyword.push({ keyword: kw, ours: top.find((t) => t.domain === ours)?.pos ?? null, top: top.map((t) => t.domain).join(', ') });
    for (const t of top) { const d = domains[t.domain] || (domains[t.domain] = { domain: t.domain, keywords: 0, best: 99, sumPos: 0 }); d.keywords++; d.sumPos += t.pos; if (t.pos < d.best) d.best = t.pos; }
  }
  const weRank = new Set(perKeyword.filter((p) => p.ours != null).map((p) => p.keyword));
  const rows = Object.values(domains).map((d) => ({ ...d, avg: Math.round((d.sumPos / d.keywords) * 10) / 10, ours: d.domain === ours ? 'you' : '', href: `/seo/domain-overview?domain=${encodeURIComponent(d.domain)}` })).sort((a, b) => b.keywords - a.keywords || a.avg - b.avg);
  return {
    state: 'ok',
    kpis: [{ label: 'Keywords checked', value: list.length }, { label: 'You in top 10', value: weRank.size, sub: ours || 'no domain' }, { label: 'Domains seen', value: rows.length }, { label: 'Gap leaders', value: rows.filter((r) => !r.ours && r.keywords >= 2).length, sub: 'in top 10 for 2+ of your keywords' }],
    tables: [
      { title: 'Domains in the top 10 (gap = many keywords, not you)', columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'ours', label: '' }, { key: 'keywords', label: 'Keywords in top 10', align: 'right' }, { key: 'best', label: 'Best pos', align: 'right' }, { key: 'avg', label: 'Avg pos', align: 'right' }], rows },
      { title: 'Per keyword', columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'ours', label: 'Your position', align: 'right' }, { key: 'top', label: 'Top 10 domains' }], rows: perKeyword },
    ],
    source: { name: 'DataForSEO SERP google/organic/live/regular (depth 10)', fetchedAt: new Date(), cost, cached },
    extra: base,
    computed: 'One live SERP per keyword (10 results). A domain counts once per keyword; "you" is the project domain. Gap leaders are domains in the top 10 for two or more of your keywords where you are absent.',
  };
}

async function trendingTopics({ project, input, dfs, req }) {
  const raw = String(req?.query?.keywords || '');
  let list = raw.split(/\r?\n|,/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length && project) list = (await q('SELECT keyword FROM keywords WHERE project_id = ? ORDER BY volume DESC LIMIT 5', [project.id])).map((k) => k.keyword);
  if (!list.length && input.keyword) list = [input.keyword];
  list = [...new Set(list)].slice(0, 5);
  const base = { app: 'trending-topics', keywords: list, raw };
  if (!list.length) return { state: 'empty', message: 'Enter up to 5 keywords (or add tracked keywords to the project).', extra: base };
  if (!dfs.isConfigured()) return { state: 'needs', message: 'Trending Topics reads Google Trends through DataForSEO.', needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' }, extra: base };
  if (!req?.query?.run) return { state: 'empty', message: `${list.length} keyword(s) ready. Press Run${priceHint(0.01, req.auth, { bare: true, sep: ':' })} (cached 7 days).`, extra: base };
  const res = await dfs.call('keywords_data/google_trends/explore/live', { keywords: list, location_code: 2840, language_code: 'en', time_range: 'past_12_months', item_types: ['google_trends_graph'] }, { ttlDays: 7 });
  const graph = dfs.items(res).find((it) => it.type === 'google_trends_graph');
  const points = graph?.data || [];
  const labels = points.map((p) => p.date_from);
  const datasets = (graph?.keywords || list).map((k, i) => ({ label: k, data: points.map((p) => (p.values || [])[i] ?? null) }));
  const rows = datasets.map((d) => { const vals = d.data.filter((v) => v != null); const last = vals.slice(-4); const first = vals.slice(0, 4); const avg = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null); return { keyword: d.label, peak: vals.length ? Math.max(...vals) : null, recent: avg(last) == null ? null : Math.round(avg(last)), earlier: avg(first) == null ? null : Math.round(avg(first)), change: avg(first) ? Math.round(((avg(last) - avg(first)) / avg(first)) * 100) : null }; });
  return {
    state: points.length ? 'ok' : 'empty',
    message: points.length ? undefined : 'Google Trends returned no graph for these keywords (too little search interest).',
    charts: [{ id: 'trend', type: 'line', title: 'Interest over time (Google Trends, 0-100, US)', labels, datasets }],
    tables: [{ title: 'Trend summary', columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'peak', label: 'Peak', align: 'right' }, { key: 'earlier', label: 'First 4 weeks avg', align: 'right' }, { key: 'recent', label: 'Last 4 weeks avg', align: 'right' }, { key: 'change', label: 'Change %', align: 'right' }], rows }],
    source: { name: 'DataForSEO keywords_data google_trends explore', fetchedAt: res.fetchedAt, cost: res.cost, cached: res.cached },
    extra: base,
    computed: 'Google Trends interest is relative (0-100 within the request). Change % compares the average of the last four weeks with the first four weeks of the 12-month window.',
  };
}

// ---------- Store ----------
registerTool('apps/store', async (ctx) => {
  const { workspace, project, req } = ctx;
  const enabled = new Set((await q('SELECT app_key FROM apps_enabled WHERE workspace_id = ?', [workspace.id])).map((r) => r.app_key));
  const app = String(req?.query?.app || '');
  const competitors = project ? (await q('SELECT domain FROM competitor_watch WHERE project_id = ? LIMIT 4', [project.id])).map((r) => r.domain) : [];
  let inner = null;
  if (app === 'serp-gap') inner = await serpGap(ctx);
  if (app === 'trending-topics') inner = await trendingTopics(ctx);
  if (app === 'playbooks') inner = { state: 'ok', extra: { app: 'playbooks', playbooks: playbooks({ project, competitors }), open: String(req?.query?.playbook || '') } };
  if (app === 'callrail') inner = { state: 'needs', message: 'CallRail is not wired yet. When it is, it needs an API key.', needs: { what: 'CallRail API access', envVar: 'CALLRAIL_API_KEY (not read by this version)' }, extra: { app: 'callrail' } };
  const collection = COLLECTIONS.some((c) => c.key === ctx.input?.tab) ? ctx.input.tab : 'all';
  const cards = APPS.filter((a) => collection === 'all' || a.collection === collection).map((a) => ({ ...a, enabled: enabled.has(a.key) }));
  const collections = COLLECTIONS.map((c) => ({ ...c, count: APPS.filter((a) => c.key === 'all' || a.collection === c.key).length }));
  return {
    ...(inner || { state: 'ok' }),
    view: 'apps-store',
    tabs: collections.map((c) => ({ key: c.key, label: c.label, count: c.count, href: `/apps/store?tab=${c.key}${project ? `&project=${project.id}` : ''}` })),
    extra: { ...(inner?.extra || {}), cards, collections, collection, current: app, enabled: [...enabled] },
    source: inner?.source || { name: 'RankHub (own mini-apps)', fetchedAt: new Date() },
    computed: inner?.computed || 'Apps run on the same DataForSEO cache and plan cap as every tool page. "Planned" means not built; "connect" means the integration exists in design but needs a credential.',
  };
});

// ---------- My Apps ----------
registerTool('apps/my-apps', async ({ workspace, project }) => {
  const enabled = await q('SELECT app_key, enabled_at FROM apps_enabled WHERE workspace_id = ? ORDER BY enabled_at DESC', [workspace.id]);
  const rows = enabled.map((e) => { const a = APPS.find((x) => x.key === e.app_key); return { app: a?.title || e.app_key, status: a?.status || '?', enabled: e.enabled_at, open: 'open', href: `/apps/store?app=${e.app_key}${project ? `&project=${project.id}` : ''}` }; });
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : 'No apps enabled. Enable them on the Store.',
    actions: [{ label: 'Open the Store', href: '/apps/store' }],
    tables: [{ title: 'Enabled apps', columns: [{ key: 'app', label: 'App' }, { key: 'status', label: 'Type' }, { key: 'enabled', label: 'Enabled', kind: 'date' }, { key: 'open', label: '', link: 'href' }], rows }],
    source: { name: 'RankHub database (apps_enabled)', fetchedAt: new Date() },
    computed: 'Enabling an app only pins it here; it does not spend anything until you run it.',
  };
});
