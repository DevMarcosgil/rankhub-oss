// Ads toolkit (phase D). Honest scope: we see paid SERP items (advertising research), Google Shopping
// results (PLA research, task queue) and Labs keyword data; we draft copy with Claude. Display-network
// intelligence (AdClarity-style creatives, spend estimates, placements) is out of scope and says so.
import { registerTool } from './registry.js';
import { shoppingObservations, shoppingDomain } from './shopping-observations.js';
import { keywordAdHistory } from './keyword-ad-history.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { locationByCode, locationName } from '../data/locations.js';
import { PRICE_ESTIMATE } from '../data/dataforseo.js';
import { isConfigured as claudeReady, needsClaude, complete as claudeComplete, parseJsonLoose } from '../integrations/claude.js';
import { htmlToText, fetchPage, tokenize } from '../engines/content-text.js';
import { keywordIdeas, clusterIdeas, serpTop10 } from './content.js';
import { postTask } from './local.js';
import { priceHint, showPrices } from '../simple/prices.js';

export const deps = { claude: (args) => claudeComplete(args), fetchPage: (url) => fetchPage(url) };

function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

function dfsNeeds(e) {
  if (e?.code === 'needs_run') return { state: 'empty', message: e.message };
  if (e?.code === 'needs_credentials') return { state: 'needs', message: e.message, needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' } };
  if (e?.code === 'cap_reached') return { state: 'error', message: e.message };
  return null;
}

// ---------- ads/get-started ----------
registerTool('ads/get-started', async () => ({
  state: 'ok',
  kpis: [
    { label: 'Data lanes', value: 3, sub: 'SERP paid items · Shopping · Labs keywords' },
    { label: 'Copy drafts', value: claudeReady() ? 'Claude connected' : 'needs key', sub: claudeReady() ? config.anthropicModel : 'ANTHROPIC_API_KEY' },
    { label: 'Display intelligence', value: 'out of scope', sub: 'no creative library, no spend estimates' },
    { label: 'Ad accounts', value: 'not connected', sub: 'Google Ads API is not part of this phase' },
  ],
  tables: [
    {
      title: 'What this toolkit can see',
      columns: [{ key: 'tool', label: 'Tool' }, { key: 'sees', label: 'What you get' }, { key: 'source', label: 'Source' }],
      rows: [
        { tool: 'Advertising Research', sees: 'Keywords where a domain currently shows text ads, and the ad title/description/URL seen in the live SERP for up to 5 of them.', source: 'Labs ranked_keywords (item_types paid) + SERP organic advanced (paid items)' },
        { tool: 'PLA Research', sees: 'Google Shopping results for a keyword: seller, title, price, rating.', source: 'merchant/google/products (task queue)' },
        { tool: 'Ads Launch Assistant', sees: 'Keyword groups with volume, CPC and top-of-page bids, plus drafted headlines and descriptions per group.', source: 'Labs keyword_ideas + Claude' },
        { tool: 'Ads AI Agent', sees: 'Headline and description variants written from your landing page text.', source: 'page fetch + Claude' },
      ],
    },
    {
      title: 'What it cannot see (and will not pretend to)',
      columns: [{ key: 'item', label: 'Item' }, { key: 'why', label: 'Why' }],
      rows: [
        { item: 'Competitor ad spend or budgets', why: 'No public source; any figure would be invented.' },
        { item: 'Display / video creatives and placements (AdClarity-style)', why: 'Out of scope for RankHub.' },
        { item: 'Complete ad archives', why: 'Keyword ad history shows only this project’s saved checks.' },
        { item: 'Your own campaign metrics', why: 'Google Ads API access is not connected in this phase.' },
      ],
    },
  ],
  source: { name: 'RankHub (static explainer)', fetchedAt: new Date(), cost: 0, cached: true },
  computed: 'This page is documentation; nothing is fetched.',
}));

// ---------- ads/launch-assistant ----------
function utmPanel(req, project) {
  const qy = req?.query || {};
  const url = qy.utm_url || (project ? `https://${project.domain}/` : '');
  const built = qy.utm_url ? buildUtm({ url: qy.utm_url, source: qy.utm_source || 'google', medium: qy.utm_medium || 'cpc', campaign: qy.utm_campaign, term: qy.utm_term, content: qy.utm_content }) : null;
  return {
    title: 'UTM builder',
    columns: [{ key: 'field', label: 'Field' }, { key: 'value', label: 'Value' }],
    rows: [
      { field: 'Landing URL', value: url },
      { field: 'utm_source / utm_medium', value: `${qy.utm_source || 'google'} / ${qy.utm_medium || 'cpc'}` },
      { field: 'utm_campaign', value: qy.utm_campaign || '(add &utm_campaign=...)' },
      { field: 'Tagged URL', value: built || (qy.utm_url ? 'not a valid http(s) URL' : 'add ?utm_url=...&utm_campaign=... to the address to build one') },
    ],
    note: 'Google Ads also supports auto-tagging (gclid); a manual UTM keeps GA4 source/medium/campaign readable for non-Google ads and offline links. Values are lower-cased with spaces as underscores; {keyword}-style ValueTrack braces are kept.',
  };
}

registerTool('ads/launch-assistant', async ({ dfs, workspace, project, input, req }) => {
  const computed = 'Keyword groups = Labs keyword_ideas (US, volume > 0, up to 100) clustered by head word; each group shows summed volume and the median CPC of its keywords. Ad copy = one Claude call over the top groups (max 5) returning 3 headlines (30 chars) and 2 descriptions (90 chars) per group, checked for length here. Nothing is pushed to Google Ads.';
  if (!input.run || !input.keyword) return { state: 'empty', message: 'Enter the product or service keyword and run. One Labs call (cached 30 days) plus one Claude call when the key is present.', tables: [utmPanel(req, project)], computed };
  let ideas;
  try { ideas = await keywordIdeas(dfs, input.keyword); } catch (e) { const n = dfsNeeds(e); if (n) return { ...n, computed }; return { state: 'error', message: e.message, computed }; }
  const { clusters } = clusterIdeas(input.keyword, ideas.items);
  const groups = clusters.slice(0, 5).map((c) => { const cpcs = c.keywords.map((k) => Number(k.cpc || 0)).filter((x) => x > 0).sort((a, b) => a - b); return { ...c, medianCpc: cpcs.length ? cpcs[Math.floor(cpcs.length / 2)] : null }; });
  const tables = [
    { title: 'Keyword groups', columns: [{ key: 'head', label: 'Group' }, { key: 'count', label: 'Keywords', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right' }, { key: 'medianCpc', label: 'Median CPC', align: 'right', kind: 'usd' }, { key: 'examples', label: 'Keywords' }], rows: groups.map((g) => ({ head: g.head, count: g.count, volume: g.volume, medianCpc: g.medianCpc, examples: g.keywords.slice(0, 6).map((k) => k.keyword).join(' · ') })) },
  ];
  const kpis = [
    { label: 'Groups', value: groups.length, sub: `${clusters.length} clusters found` },
    { label: 'Keywords', value: ideas.items.length, sub: 'US, volume > 0' },
    { label: 'Volume (top groups)', value: groups.reduce((n, g) => n + g.volume, 0), sub: 'monthly searches' },
    { label: 'Ad copy', value: claudeReady() ? 'drafted' : 'needs key', sub: claudeReady() ? config.anthropicModel : 'ANTHROPIC_API_KEY' },
  ];
  const source = { name: 'DataForSEO Labs keyword_ideas' + (claudeReady() ? ' · Claude' : ''), fetchedAt: ideas.fetchedAt, cost: ideas.cost, cached: ideas.cached };
  if (!ideas.items.length) return { state: 'empty', message: 'No keyword ideas with volume for this seed.', kpis, tables, source, computed };
  if (!claudeReady()) return { state: 'ok', message: 'Keyword groups are ready. Add ANTHROPIC_API_KEY to draft the ad copy.', needs: needsClaude(), kpis, tables, source, computed };
  try {
    const out = await deps.claude({
      system: `You write Google Search ad copy for ${project ? `${project.name} (${project.domain})` : 'a local business'} in ${locationName(input.location)}. Return ONLY a JSON array: [{"group": "<group name>", "headlines": ["...", "...", "..."], "descriptions": ["...", "..."]}]. Headlines are at most 30 characters, descriptions at most 90 characters, sentence case, no exclamation marks in headlines, no prices, no guarantees, no claims you cannot see in the input.`,
      user: groups.map((g) => `Group "${g.head}": ${g.keywords.slice(0, 8).map((k) => k.keyword).join(', ')}`).join('\n'),
      maxTokens: 2000,
    });
    const parsed = parseJsonLoose(out.text);
    const copyRows = [];
    if (Array.isArray(parsed)) {
      for (const g of parsed) {
        for (const h of g.headlines || []) copyRows.push({ group: g.group, kind: 'headline', text: h, chars: String(h).length, ok: String(h).length <= 30 ? 'ok' : 'over 30' });
        for (const d of g.descriptions || []) copyRows.push({ group: g.group, kind: 'description', text: d, chars: String(d).length, ok: String(d).length <= 90 ? 'ok' : 'over 90' });
      }
    }
    tables.push({ title: 'Drafted ad copy', columns: [{ key: 'group', label: 'Group' }, { key: 'kind', label: 'Part' }, { key: 'text', label: 'Text' }, { key: 'chars', label: 'Chars', align: 'right' }, { key: 'ok', label: 'Limit' }], rows: copyRows, note: copyRows.length ? 'Google limits: headline 30, description 90. Rows marked over the limit need trimming.' : `Claude returned no parseable JSON: ${out.text.slice(0, 200)}` });
    await q('INSERT INTO content_docs (workspace_id, project_id, kind, title, body, meta) VALUES (?, ?, "draft", ?, ?, ?)', [workspace.id, project?.id || null, `Ad copy: ${input.keyword}`, out.text, JSON.stringify({ kind: 'ad-copy', keyword: input.keyword, groups: groups.map((g) => g.head), model: out.model, usage: out.usage })]);
    return { state: 'ok', kpis, tables, source, computed };
  } catch (e) {
    return { state: 'error', message: `Claude: ${e.message}. Keyword groups are still shown.`, kpis, tables, source, computed };
  }
});

// ---------- ads/ads-agent ----------
registerTool('ads/ads-agent', async ({ req, workspace, project, input }) => {
  const computed = 'The landing page is fetched and reduced to visible text (capped at 8,000 characters). One Claude call returns 8 headlines (30 chars) and 4 descriptions (90 chars) plus 3 callouts, written only from what the page says; lengths are checked here. Saved to content_docs.';
  if (!claudeReady()) return { state: 'needs', message: 'The Ads AI Agent needs the Claude key.', needs: needsClaude(), computed };
  if (!input.run || !input.url) return { state: 'empty', message: 'Paste the landing page URL and run.', computed };
  let page;
  try { const f = await deps.fetchPage(input.url); page = htmlToText(f.html); } catch (e) { return { state: 'error', message: `Could not fetch ${input.url}: ${e.message}`, computed }; }
  try {
    const out = await deps.claude({
      system: 'You write Google Search ad variants from a landing page. Return ONLY JSON: {"headlines": [8 strings, max 30 chars each], "descriptions": [4 strings, max 90 chars each], "callouts": [3 strings, max 25 chars each]}. Use only offers, services and locations present in the page text. No prices unless the page states them verbatim. No exclamation marks in headlines.',
      user: `Page title: ${page.title}\nHeadings: ${page.headings.map((h) => h.text).slice(0, 15).join(' | ')}\n\nPage text:\n${page.text.slice(0, 8000)}`,
      maxTokens: 1500,
    });
    const parsed = parseJsonLoose(out.text) || {};
    const rows = [];
    for (const [kind, limit] of [['headlines', 30], ['descriptions', 90], ['callouts', 25]]) for (const t of parsed[kind] || []) rows.push({ kind: kind.replace(/s$/, ''), text: t, chars: String(t).length, ok: String(t).length <= limit ? 'ok' : `over ${limit}` });
    await q('INSERT INTO content_docs (workspace_id, project_id, kind, title, body, meta) VALUES (?, ?, "draft", ?, ?, ?)', [workspace.id, project?.id || null, `Ad variants: ${page.title || input.url}`.slice(0, 255), out.text, JSON.stringify({ kind: 'ad-variants', url: input.url, model: out.model, usage: out.usage })]);
    return {
      state: rows.length ? 'ok' : 'error',
      message: rows.length ? undefined : `Claude returned no parseable JSON: ${out.text.slice(0, 200)}`,
      kpis: [{ label: 'Variants', value: rows.length, sub: `${rows.filter((r) => r.ok === 'ok').length} within limits` }, { label: 'Page words', value: page.wordCount, sub: page.title.slice(0, 60) }, { label: 'Headings', value: page.headings.length }, { label: 'Tokens', value: `${out.usage.input ?? '?'} / ${out.usage.output ?? '?'}`, sub: out.model }],
      tables: [{ title: 'Ad variants', columns: [{ key: 'kind', label: 'Part' }, { key: 'text', label: 'Text' }, { key: 'chars', label: 'Chars', align: 'right' }, { key: 'ok', label: 'Limit' }], rows }],
      source: { name: 'page fetch · Claude API', fetchedAt: new Date(), cost: 0, cached: false },
      computed,
    };
  } catch (e) { return { state: 'error', message: `Claude: ${e.message}`, computed }; }
});

// ---------- ads/advertising-research ----------
// A run (priced first, then confirmed) is stored in the dedicated ads_history table (migration 010) so the
// tabs, the History tab and the "changes" comparison against the previous run cost nothing after the first pull.
// Paid keywords grouped by landing URL ('url') or host ('host'). Exported for tests.
export function paidLandingGroups(paidKw, by = 'url') {
  const m = new Map();
  for (const k of paidKw || []) {
    if (!k.url) continue;
    let key = k.url;
    if (by === 'host') { try { key = new URL(k.url).hostname.replace(/^www\./, ''); } catch { continue; } }
    else key = String(k.url).replace(/[?#].*$/, '');
    const g = m.get(key) || { key, keywords: 0, volume: 0, cpcs: [], bestPos: null, kws: [] };
    g.keywords++; g.volume += Number(k.volume || 0); if (k.cpc != null) g.cpcs.push(Number(k.cpc));
    if (k.position != null && (g.bestPos == null || k.position < g.bestPos)) g.bestPos = k.position;
    g.kws.push(k.keyword);
    m.set(key, g);
  }
  return [...m.values()].map((g) => ({ key: g.key, keywords: g.keywords, volume: g.volume, avgCpc: g.cpcs.length ? Math.round((g.cpcs.reduce((a, b) => a + b, 0) / g.cpcs.length) * 100) / 100 : null, bestPos: g.bestPos, examples: g.kws.slice(0, 4).join(' · ') })).sort((a, b) => b.volume - a.volume || b.keywords - a.keywords);
}

// E100: UTM builder for ad landing URLs ($0, no call). Returns null when the URL is not http(s).
export function buildUtm({ url, source, medium, campaign, term, content } = {}) {
  let u;
  try { u = new URL(String(url || '').trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const clean = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_.\-{}]/g, '').slice(0, 100);
  const pairs = [['utm_source', source], ['utm_medium', medium], ['utm_campaign', campaign], ['utm_term', term], ['utm_content', content]];
  for (const [k, v] of pairs) { const c = clean(v); if (c) u.searchParams.set(k, c); }
  return u.toString();
}

const ADS_TABS = [{ key: 'positions', label: 'Positions' }, { key: 'changes', label: 'Position changes' }, { key: 'competitors', label: 'Competitors' }, { key: 'ads-copies', label: 'Ads copies' }, { key: 'pages', label: 'Pages' }, { key: 'subdomains', label: 'Subdomains' }, { key: 'history', label: 'Ads history' }, { key: 'keyword-history', label: 'Keyword ad history' }];
const MONEY_TAB = { key: 'money', label: 'Ads on your keywords' };
const moneyLink = (project) => (project ? [{ label: 'Ads on your money keywords', href: `/ads/advertising-research?project=${project.id}&domain=${encodeURIComponent(project.domain)}&tab=money` }] : []);

// ---------- G57: ads copies on the project's money keywords ----------
// Money keywords = the project's tracked keywords tagged "money" (Position Tracking tags), else the tracked
// keywords with the highest CPC, then volume. One live SERP per keyword (advanced, depth 10, the project
// location; cached 7 days by the DataForSEO client) and every "paid" item is stored as a run in ads_history
// (kind "copies"). Priced before Run; a page load only reads the stored run.
export const MONEY_MAX = 10;
export async function moneyKeywords(projectId, max = MONEY_MAX) {
  const rows = await q('SELECT keyword, tags, cpc, volume, location_code FROM keywords WHERE project_id = ? ORDER BY (FIND_IN_SET("money", REPLACE(LOWER(COALESCE(tags, "")), " ", "")) > 0) DESC, cpc IS NULL, cpc DESC, volume IS NULL, volume DESC, id ASC LIMIT ?', [projectId, max]);
  const tagged = rows.filter((r) => String(r.tags || '').toLowerCase().split(/[\s,]+/).includes('money'));
  return { list: (tagged.length ? tagged : rows).map((r) => ({ keyword: r.keyword, cpc: r.cpc == null ? null : Number(r.cpc), volume: r.volume, tagged: tagged.length > 0 })), tagged: tagged.length > 0 };
}

async function moneyAdsTab({ req, dfs, input, workspace, project, query, base }) {
  const action = input.run ? String(query.action || '') : '';
  const computed = `Money keywords = up to ${MONEY_MAX} tracked keywords tagged "money" in Position Tracking (or, with no tag, the tracked keywords with the highest CPC, then volume). Run = one live Google SERP per keyword (advanced, depth 10, the project location) ${priceHint(PRICE_ESTIMATE['serp/google/organic/live/advanced'], req.auth, { bare: true, sep: ' at' })}${showPrices(req.auth) ? ' each' : ''}, cached 7 days; every paid item (advertiser, title, description, URL, ad position) is stored as a run. Only ads present at fetch time are seen; nothing is estimated.`;
  if (!project) return { ...base, state: 'empty', message: 'Ads on your keywords works per project: open a project first.', tables: [], computed };
  const mk = await moneyKeywords(project.id);
  const loc = project.location_code || input.location;
  const est = Math.round(mk.list.length * PRICE_ESTIMATE['serp/google/organic/live/advanced'] * 10000) / 10000;
  const runHref = `/ads/advertising-research?project=${project.id}&domain=${encodeURIComponent(project.domain)}&tab=money&run=1&action=money`;
  if (!mk.list.length) return { ...base, state: 'empty', message: 'No tracked keywords on this project. Add keywords in Position Tracking (tag the ones that make money with "money"), then Run here.', tables: [], actions: [], computed };
  let snapRow;
  let fresh = null;
  if (action === 'money') {
    const ads = []; const checked = []; let cost = 0; let cached = true;
    for (const k of mk.list) {
      try {
        const sp = await serpTop10(dfs, k.keyword, loc);
        cost += sp.cost || 0; cached = cached && sp.cached;
        checked.push({ keyword: k.keyword, ads: sp.paid.length, fetchedAt: sp.fetchedAt, cached: sp.cached });
        for (const p of sp.paid) ads.push({ keyword: k.keyword, rank: p.rank, domain: p.domain, ours: p.domain && p.domain.replace(/^www\./, '') === project.domain ? 'yes' : '', title: p.title, description: p.description, url: p.url });
      } catch (e) { const n = dfsNeeds(e); if (n) return { ...base, ...n, tables: [], computed }; checked.push({ keyword: k.keyword, ads: null, error: e.message }); }
    }
    cost = Math.round(cost * 1e6) / 1e6;
    const meta = { keywords: mk.list, checked, ads, location: loc, cost, cached };
    const ins = await q('INSERT INTO ads_history (workspace_id, project_id, kind, domain, location_code, paid_keywords, ads_captured, cost, cached, meta) VALUES (?, ?, "copies", ?, ?, ?, ?, ?, ?, ?)', [workspace.id, project.id, project.domain, loc, mk.list.length, ads.length, cost, cached ? 1 : 0, JSON.stringify(meta)]);
    snapRow = { id: ins.insertId, created_at: new Date(), meta };
    fresh = { cost, cached };
  } else {
    const r = await one('SELECT id, created_at, meta FROM ads_history WHERE workspace_id = ? AND project_id = ? AND kind = "copies" ORDER BY id DESC LIMIT 1', [workspace.id, project.id]);
    if (r) snapRow = { id: r.id, created_at: r.created_at, meta: parseJson(r.meta) || {} };
  }
  const kwTable = { title: `Money keywords (${mk.list.length})`, columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }], rows: mk.list, note: mk.tagged ? 'Tagged "money" in Position Tracking.' : 'No keyword is tagged "money" yet, so these are the tracked keywords with the highest CPC.' };
  if (!snapRow) {
    return { ...base, state: 'empty', message: `Ready: ${mk.list.length} SERP calls (${locationName(loc)})${priceHint(est, req.auth, { bare: true, sep: ', ', prefix: 'estimated' })}. Confirm to spend it.`, kpis: [...(showPrices(req.auth) ? [{ label: 'Estimated cost', value: `$${est.toFixed(4)}`, sub: `${mk.list.length} SERPs, cached 7 days` }] : []), { label: 'Money keywords', value: mk.list.length, sub: mk.tagged ? 'tagged "money"' : 'highest CPC' }], actions: [{ label: `Run${priceHint(est, req.auth)}`, href: runHref }], tables: [kwTable], source: { name: 'not fetched (confirm to run)', fetchedAt: null, cost: 0 }, computed };
  }
  const m = snapRow.meta || {};
  const ads = m.ads || [];
  const advertisers = [...new Set(ads.map((a) => a.domain).filter(Boolean))];
  return {
    ...base,
    state: ads.length ? 'ok' : 'empty',
    message: fresh ? `${showPrices(req.auth) ? `Actual cost $${fresh.cost.toFixed(4)}` : 'Done'}${fresh.cached ? ' (cache)' : ''}. Stored as run #${snapRow.id}.${ads.length ? '' : ' No paid items in these SERPs at fetch time.'}` : `Stored run #${snapRow.id} from ${new Date(snapRow.created_at).toISOString().slice(0, 16).replace('T', ' ')} UTC, read for free.${ads.length ? '' : ' It found no paid items.'} Running again${priceHint(est, req.auth, { bare: true, sep: ' costs' })}.`,
    kpis: [
      { label: 'Keywords checked', value: (m.checked || []).length, sub: `${(m.checked || []).filter((c) => c.ads > 0).length} showed ads` },
      { label: 'Ads captured', value: ads.length, sub: `${ads.filter((a) => a.ours).length} from ${project.domain}` },
      { label: 'Advertisers', value: advertisers.length, sub: advertisers.slice(0, 3).join(', ') },
      ...(showPrices(req.auth) ? [{ label: 'Estimated re-run', value: `$${est.toFixed(4)}`, sub: 'SERPs cached 7 days' }] : []),
    ],
    actions: [{ label: `Run again${priceHint(est, req.auth)}`, href: runHref }],
    tables: [
      { title: `Ads seen on your money keywords (${ads.length})`, columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'rank', label: 'Ad #', align: 'right' }, { key: 'domain', label: 'Advertiser' }, { key: 'ours', label: 'You?' }, { key: 'title', label: 'Title', link: 'url' }, { key: 'description', label: 'Description' }], rows: ads, note: ads.length ? undefined : 'No paid items at fetch time.' },
      kwTable,
    ],
    source: { name: 'DataForSEO SERP organic advanced (paid items) -> ads_history', fetchedAt: snapRow.created_at, cost: fresh ? fresh.cost : 0, cached: fresh ? fresh.cached : true },
    computed,
  };
}

async function latestAdsSnap(workspaceId, projectId, domain, locationCode, beforeId = null) {
  const r = await one(`SELECT id, meta, created_at FROM ads_history WHERE workspace_id = ? AND project_id <=> ? AND kind = "search" AND domain = ? AND location_code = ? ${beforeId ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT 1`, beforeId ? [workspaceId, projectId, domain, locationCode, beforeId] : [workspaceId, projectId, domain, locationCode]);
  return r ? { id: r.id, createdAt: r.created_at, ...(parseJson(r.meta) || {}) } : null;
}

registerTool('ads/advertising-research', async ({ req, dfs, input, workspace, project }) => {
  const query = req?.query || {};
  const action = input.run ? String(query.action || '') : '';
  const domain = input.domain;
  if (query.project != null && String(query.project) !== String(project?.id)) {
    return {state:'empty', statusCode:404, message:'Project not found.'};
  }
  if (input.tab === 'keyword-history') {
    const tabs = ADS_TABS.map(t => ({...t,href:'/ads/advertising-research?' + new URLSearchParams({
      ...(project && {project:project.id}),tab:t.key,...(domain && t.key!=='keyword-history' && {domain}),
    })}));
    return keywordAdHistory({workspace,project,query,tabs});
  }
  const maxSerps = Math.max(1, Math.min(5, Number(query.serps || 5) || 5));
  const est = Math.round((PRICE_ESTIMATE['dataforseo_labs/google/ranked_keywords/live'] + maxSerps * PRICE_ESTIMATE['serp/google/organic/live/advanced']) * 10000) / 10000;
  const computed = `Step 1: Labs ranked_keywords for the domain with item_types ["paid"] (keywords where Labs saw a text ad from this domain; US database, limit 20, ordered by volume). Step 2: for up to ${maxSerps} of those keywords, one live SERP (advanced, depth 10, ${locationName(input.location)}) and every item of type "paid" is listed with its advertiser domain, title, description and URL. ${showPrices(req.auth) ? `Estimated before running: $${est.toFixed(4)}; actual cost is read from the responses.` : ''} If Labs has no paid keywords for the domain, that is reported, not replaced with organic keywords. Every run is stored; Positions, Competitors and Ads copies read the stored run for free, and Position changes compares it with the run before it (new, lost, moved ad positions). There is no ad history beyond runs made here.`;
  if (input.tab === 'money' || action === 'money') return moneyAdsTab({ req, dfs, input, workspace, project, query, base: { tabs: [...ADS_TABS.map((t) => ({ ...t, href: `/ads/advertising-research?${project ? `project=${project.id}&` : ''}domain=${encodeURIComponent(domain || project?.domain || '')}&tab=${t.key}` })), MONEY_TAB] } });
  if (!domain) return { state: 'empty', message: 'Enter a domain.', tabs: ADS_TABS, computed };
  const runHref = `/ads/advertising-research?${project ? `project=${project.id}&` : ''}run=1&action=run&domain=${encodeURIComponent(domain)}&location=${input.location}&serps=${maxSerps}`;

  let snap = null;
  let fresh = null;
  if (action === 'run') {
    let cost = 0;
    let cached = true;
    let paidKw;
    try {
      const r = await dfs.call('dataforseo_labs/google/ranked_keywords/live', { target: domain, location_code: 2840, language_code: 'en', item_types: ['paid'], limit: 20, order_by: ['keyword_data.keyword_info.search_volume,desc'] }, { ttlDays: 7 });
      cost += r.cost; cached = cached && r.cached;
      paidKw = (r.result?.[0]?.items || []).map((it) => ({ keyword: it.keyword_data?.keyword, volume: it.keyword_data?.keyword_info?.search_volume ?? null, cpc: it.keyword_data?.keyword_info?.cpc ?? null, position: it.ranked_serp_element?.serp_item?.rank_group ?? null, title: it.ranked_serp_element?.serp_item?.title ?? null, url: it.ranked_serp_element?.serp_item?.url ?? null })).filter((k) => k.keyword);
    } catch (e) { const n = dfsNeeds(e); if (n) return { ...n, computed }; return { state: 'error', message: e.message, computed }; }
    const ads = [];
    const checked = [];
    for (const k of paidKw.slice(0, maxSerps)) {
      try {
        const sp = await serpTop10(dfs, k.keyword, input.location);
        cost += sp.cost; cached = cached && sp.cached;
        checked.push({ keyword: k.keyword, ads: sp.paid.length, fetchedAt: sp.fetchedAt, cached: sp.cached });
        for (const p of sp.paid) ads.push({ keyword: k.keyword, rank: p.rank, domain: p.domain, ours: p.domain && p.domain.replace(/^www\./, '') === domain ? 'yes' : '', title: p.title, description: p.description, url: p.url });
      } catch (e) { checked.push({ keyword: k.keyword, ads: null, error: e.message }); }
    }
    cost = Math.round(cost * 1e6) / 1e6;
    const meta = { domain, location: input.location, paidKw, ads, checked, cost, cached };
    const prevSnap = await latestAdsSnap(workspace.id, project?.id || null, domain, input.location);
    const ins = await q('INSERT INTO ads_history (workspace_id, project_id, kind, domain, location_code, paid_keywords, ads_captured, cost, cached, meta) VALUES (?, ?, "search", ?, ?, ?, ?, ?, ?, ?)', [workspace.id, project?.id || null, domain, input.location, paidKw.length, ads.length, cost, cached ? 1 : 0, JSON.stringify(meta)]);
    snap = { id: ins.insertId, createdAt: new Date(), ...meta };
    fresh = { cost, cached, prev: prevSnap };
  } else {
    snap = await latestAdsSnap(workspace.id, project?.id || null, domain, input.location);
  }

  if (!snap) {
    return {
      state: 'empty',
      tabs: ADS_TABS,
      message: `Ready for ${domain}: 1 Labs call + up to ${maxSerps} SERP calls${priceHint(est, req.auth, { bare: true, sep: ', ', prefix: 'estimated' })}. Confirm to spend it.`,
      kpis: [...(showPrices(req.auth) ? [{ label: 'Estimated cost', value: `$${est.toFixed(4)}`, sub: `1 Labs + ${maxSerps} SERPs` }] : []), { label: 'Domain', value: domain }, { label: 'Location', value: locationName(input.location), sub: 'for the SERP step' }, { label: 'Keywords', value: 20, sub: 'Labs paid keywords, by volume' }],
      actions: [{ label: `Run${priceHint(est, req.auth)}`, href: runHref }, ...moneyLink(project)],
      source: { name: 'not fetched (confirm to run)', fetchedAt: null, cost: 0 },
      computed,
    };
  }

  const { paidKw = [], ads = [], checked = [] } = snap;
  const prev = fresh ? fresh.prev : await latestAdsSnap(workspace.id, project?.id || null, domain, input.location, snap.id);
  const tab = ADS_TABS.some((t) => t.key === input.tab) ? input.tab : 'positions';
  const advertisers = [...new Set(ads.map((a) => a.domain).filter(Boolean))];
  const tabs = ADS_TABS.map((t) => ({ ...t, count: t.key === 'positions' ? paidKw.length : t.key === 'competitors' ? advertisers.length : t.key === 'ads-copies' ? ads.length : undefined }));
  const source = { name: 'DataForSEO Labs ranked_keywords (paid) · SERP organic advanced', fetchedAt: snap.createdAt, cost: fresh ? fresh.cost : 0, cached: fresh ? fresh.cached : true };
  const rerun = [{ label: `Run again${priceHint(est, req.auth)}`, href: runHref }, ...moneyLink(project)];
  const message = fresh ? (paidKw.length ? `${showPrices(req.auth) ? `Actual cost $${fresh.cost.toFixed(4)}. ` : ''}Stored as run #${snap.id}.` : `Labs has no paid keywords on record for ${domain} (US). The domain may not run search ads, or Labs has not seen them.`) : `Stored run #${snap.id} from ${new Date(snap.createdAt).toISOString().slice(0, 16).replace('T', ' ')} UTC, read for free. Running again${priceHint(est, req.auth, { bare: true, sep: ' costs' })}.`;
  const base = {
    state: paidKw.length ? 'ok' : 'empty', message, tabs, actions: rerun, source, computed,
    kpis: [
      { label: 'Paid keywords (Labs)', value: paidKw.length, sub: 'US database, top 20 by volume' },
      { label: 'SERPs checked', value: checked.length, sub: `${checked.filter((c) => c.ads != null).length} succeeded` },
      { label: 'Ads captured', value: ads.length, sub: `${ads.filter((a) => a.ours).length} from ${domain}` },
      { label: 'Advertisers seen', value: advertisers.length, sub: advertisers.slice(0, 3).join(', ') },
    ],
  };
  if (tab === 'changes') {
    if (!prev) return { ...base, tables: [], message: `${message} Position changes need two runs; this is the first for ${domain}, so nothing to compare yet.` };
    const pm = new Map((prev.paidKw || []).map((k) => [k.keyword, k]));
    const cm = new Map(paidKw.map((k) => [k.keyword, k]));
    const rows = [];
    for (const k of paidKw) {
      const o = pm.get(k.keyword);
      if (!o) rows.push({ keyword: k.keyword, change: 'new', was: null, now: k.position, moved: null, volume: k.volume });
      else if (o.position !== k.position) rows.push({ keyword: k.keyword, change: 'moved', was: o.position, now: k.position, moved: o.position != null && k.position != null ? o.position - k.position : null, volume: k.volume });
    }
    for (const o of prev.paidKw || []) if (!cm.has(o.keyword)) rows.push({ keyword: o.keyword, change: 'lost', was: o.position, now: null, moved: null, volume: o.volume });
    return { ...base, kpis: [{ label: 'New', value: rows.filter((r) => r.change === 'new').length }, { label: 'Lost', value: rows.filter((r) => r.change === 'lost').length }, { label: 'Moved', value: rows.filter((r) => r.change === 'moved').length }, { label: 'Compared with', value: `run #${prev.id}`, sub: new Date(prev.createdAt).toISOString().slice(0, 10) }], tables: [{ title: `Position changes vs run #${prev.id} (${rows.length})`, columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'change', label: 'Change', kind: 'chip' }, { key: 'was', label: 'Was', align: 'right' }, { key: 'now', label: 'Now', align: 'right' }, { key: 'moved', label: 'Places gained', align: 'right', kind: 'delta' }, { key: 'volume', label: 'Volume', align: 'right' }], rows, note: 'Ad position = rank_group of the ad item Labs recorded. Positive places gained = the ad moved up.' }] };
  }
  // E161: Pages and Subdomains tabs re-cut the stored paid keywords by landing URL / host (no new call).
  if (tab === 'pages' || tab === 'subdomains') {
    const groups = paidLandingGroups(paidKw, tab === 'pages' ? 'url' : 'host');
    const label = tab === 'pages' ? 'Landing page' : 'Subdomain';
    return {
      ...base,
      kpis: [{ label: tab === 'pages' ? 'Landing pages' : 'Subdomains', value: groups.length }, { label: 'Paid keywords', value: paidKw.length }, { label: 'Volume covered', value: groups.reduce((n, g) => n + g.volume, 0), sub: 'monthly searches' }],
      tables: [{ title: `${label}s in ${domain}'s search ads (${groups.length})`, columns: [{ key: 'key', label }, { key: 'keywords', label: 'Paid keywords', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'avgCpc', label: 'Avg CPC', align: 'right', kind: 'usd' }, { key: 'bestPos', label: 'Best ad position', align: 'right' }, { key: 'examples', label: 'Keywords' }], rows: groups, note: groups.length ? `Grouped from the stored Labs paid keywords of run #${snap.id} (no new call).` : 'No landing URLs on the stored paid keywords.' }],
    };
  }
  if (tab === 'competitors') {
    const m = new Map();
    for (const a of ads) {
      if (!a.domain) continue;
      const g = m.get(a.domain) || { domain: a.domain, ads: 0, keywords: new Set(), posSum: 0, ours: a.ours };
      g.ads++; g.keywords.add(a.keyword); g.posSum += Number(a.rank) || 0;
      m.set(a.domain, g);
    }
    const rows = [...m.values()].map((g) => ({ domain: g.domain, keywords: g.keywords.size, ads: g.ads, avgPosition: Math.round((g.posSum / g.ads) * 10) / 10, target: g.ours || '' })).sort((x, y) => y.keywords - x.keywords || x.avgPosition - y.avgPosition);
    return { ...base, tables: [{ title: `Advertisers in the checked SERPs (${rows.length})`, columns: [{ key: 'domain', label: 'Advertiser' }, { key: 'keywords', label: 'Keywords', align: 'right' }, { key: 'ads', label: 'Ads', align: 'right' }, { key: 'avgPosition', label: 'Avg ad position', align: 'right' }, { key: 'target', label: 'Target?' }], rows, note: `From the ${checked.filter((c) => c.ads != null).length} SERPs checked; not a full competitor list.` }] };
  }
  if (tab === 'history') {
    const runs = await q('SELECT id, created_at, location_code, paid_keywords, ads_captured, cost, cached, meta FROM ads_history WHERE workspace_id = ? AND project_id <=> ? AND kind = "search" AND domain = ? ORDER BY id DESC LIMIT 30', [workspace.id, project?.id || null, domain]);
    const seen = new Map();
    for (const r of [...runs].reverse()) {
      for (const a of (parseJson(r.meta)?.ads || [])) {
        const key = `${a.domain}|${a.title}|${a.description}`;
        const g = seen.get(key) || { advertiser: a.domain, title: a.title, description: a.description, keyword: a.keyword, first: r.created_at, last: r.created_at, runs: 0 };
        g.last = r.created_at; g.runs++;
        seen.set(key, g);
      }
    }
    const copies = [...seen.values()].sort((x, y) => new Date(y.last) - new Date(x.last)).slice(0, 300);
    return { ...base, kpis: [{ label: 'Stored runs', value: runs.length, sub: 'this domain, last 30' }, { label: 'Distinct ads', value: copies.length, sub: 'by advertiser + title + description' }, ...(showPrices(req.auth) ? [{ label: 'Spent', value: `$${runs.reduce((n, r) => n + Number(r.cost || 0), 0).toFixed(4)}`, sub: 'across stored runs' }] : [])], tables: [
      { title: `Ad copies over time (${copies.length})`, columns: [{ key: 'advertiser', label: 'Advertiser' }, { key: 'title', label: 'Title' }, { key: 'description', label: 'Description' }, { key: 'keyword', label: 'Keyword' }, { key: 'first', label: 'First seen', kind: 'date' }, { key: 'last', label: 'Last seen', kind: 'date' }, { key: 'runs', label: 'Runs seen', align: 'right' }], rows: copies, note: 'History starts at the first stored run; an ad missing from a run may simply not have been shown that day.' },
      { title: 'Stored runs', columns: [{ key: 'id', label: 'Run', align: 'right' }, { key: 'created_at', label: 'Fetched', kind: 'datetime' }, { key: 'location', label: 'Location' }, { key: 'paid_keywords', label: 'Paid keywords', align: 'right' }, { key: 'ads_captured', label: 'Ads captured', align: 'right' }, { key: 'cost', label: 'Cost', kind: 'usd', align: 'right' }, { key: 'cached', label: 'Cached', kind: 'chip' }], rows: runs.map((r) => ({ ...r, location: locationName(r.location_code), cached: r.cached ? 'cache' : 'paid' })) },
    ] };
  }
  if (tab === 'ads-copies') {
    return { ...base, tables: [{ title: 'Ads seen in the live SERP', columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'rank', label: 'Ad #', align: 'right' }, { key: 'domain', label: 'Advertiser' }, { key: 'ours', label: 'Target?' }, { key: 'title', label: 'Title', link: 'url' }, { key: 'description', label: 'Description' }], rows: ads, note: ads.length ? undefined : 'No paid items in the checked SERPs at fetch time.' }] };
  }
  return { ...base, tables: [{ title: `Paid keywords for ${domain} (Labs)`, columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'volume', label: 'Volume', align: 'right' }, { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' }, { key: 'position', label: 'Ad position', align: 'right' }, { key: 'title', label: 'Ad title (Labs)', link: 'url' }], rows: paidKw }] };
});

// ---------- ads/pla-research ----------
// Merchant tasks use country codes. Labs has a US fallback for unknown inputs,
// which would silently buy a US result for an unsupported country here.
const merchantCountries = new Map([
  [2840, 'United States'], [2826, 'United Kingdom'], [2124, 'Canada'], [2036, 'Australia'],
  [2372, 'Ireland'], [2554, 'New Zealand'], [2484, 'Mexico'], [2724, 'Spain'],
]);
const countryOptions = () => Array.from(merchantCountries, ([value, label]) => ({ value, label }));
export function merchantLocation(code) {
  if (!['number', 'string'].includes(typeof code) || !/^[1-9]\d{0,9}$/.test(String(code))) return null;
  const n = Number(code);
  if (merchantCountries.has(n)) return n;
  // The curated city, state and county list includes US locations only.
  return locationByCode(n)?.name.endsWith('United States') ? 2840 : null;
}

const merchantCurrency = raw => typeof raw === 'string' && /^[a-z]{3}$/i.test(raw.trim()) ? raw.trim().toUpperCase() : null;
function merchantCents(raw) {
  if (typeof raw !== 'number' && !(typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw))) return null;
  const cents = Math.round(Number(raw) * 100);
  return cents > 0 && Number.isSafeInteger(cents) ? cents : null;
}
function priceSummary(items) {
  const currencies = new Set();
  const prices = [];
  for (const item of items) {
    const cents = merchantCents(item.price);
    if (cents == null) continue;
    prices.push(cents);
    currencies.add(merchantCurrency(item.currency));
  }
  if (currencies.size > 1) return { currency: 'Mixed', range: 'Multiple currencies', low: null, high: null };
  const [currency] = currencies;
  if (!prices.length) return { currency: null, range: '—', low: null, high: null };
  prices.sort((a, b) => a - b);
  const low = prices[0] / 100, high = prices.at(-1) / 100;
  const middle = Math.floor(prices.length / 2);
  const median = prices.length % 2 ? prices[middle] : Math.round((prices[middle - 1] + prices[middle]) / 2);
  const range = low === high ? low.toFixed(2) : low.toFixed(2) + ' – ' + high.toFixed(2);
  return { currency, low, high, median: median / 100, range: currency ? currency + ' ' + range : range + ' (currency unknown)' };
}

const productItems = job => {
  const result = parseJson(job.result);
  if (job.state !== 'done' || result?.error || !Array.isArray(result?.items)) return [];
  return result.items.filter(it => it?.type === 'google_shopping_serp' || it?.type === 'google_shopping_paid');
};

// Keep currency and market in the grouping key even for callers passing several markets.
export function plaCopies(jobs) {
  const by = new Map();
  for (const j of [...(jobs || [])].reverse()) {
    const location = parseJson(j.payload)?.location ?? null;
    const at = j.updated_at ? new Date(j.updated_at) : null;
    for (const it of productItems(j)) {
      const seller = it.seller || it.domain || '(unknown)';
      const title = String(it.title || '').trim();
      if (!title) continue;
      const currency = merchantCurrency(it.currency);
      const key = JSON.stringify([location, currency, seller.toLowerCase(), title.toLowerCase()]);
      const c = by.get(key) || { seller, title, currency, location, url: it.shopping_url || null, prices: [], seen: 0, bestRank: null, paid: false, first: at, last: at, jobs: new Set() };
      c.prices.push(it);
      if (!c.jobs.has(j.id)) { c.jobs.add(j.id); c.seen++; }
      c.bestRank = c.bestRank == null ? it.rank_absolute ?? null : Math.min(c.bestRank, it.rank_absolute ?? c.bestRank);
      if (it.type === 'google_shopping_paid') c.paid = true;
      c.last = at;
      const cents = merchantCents(it.price);
      if (cents != null) c.latest = cents / 100;
      by.set(key, c);
    }
  }
  return [...by.values()].map(({ prices, jobs, latest, ...row }) => ({
    ...row, price: latest ?? null, priceRange: priceSummary(prices).range, kind: row.paid ? 'paid' : 'shopping',
  })).sort((a, b) => b.seen - a.seen || (a.bestRank ?? 999) - (b.bestRank ?? 999));
}

async function merchantJobs(workspace, project, keyword, location) {
  const params = [workspace.id, project.id, keyword];
  const country = location === 'unknown'
    ? "COALESCE(JSON_TYPE(JSON_EXTRACT(payload,'$.location')),'NULL')='NULL'"
    : "JSON_TYPE(JSON_EXTRACT(payload,'$.location'))='INTEGER' AND JSON_EXTRACT(payload,'$.location')=?";
  if (location !== 'unknown') params.push(location);
  return q(`SELECT id,state,result,payload,created_at,updated_at FROM jobs
    WHERE workspace_id=? AND type='dfs_task' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.kind'))='merchant'
      AND JSON_TYPE(JSON_EXTRACT(payload,'$.projectId'))='INTEGER'
      AND JSON_EXTRACT(payload,'$.projectId')=? AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.keyword'))=?
      AND ${country}
    ORDER BY id DESC LIMIT 30`, params);
}

const savedShopping='observed-keywords';
const shoppingHref=(id,fields)=>'/ads/pla-research?'+new URLSearchParams({project:id,...fields});
async function merchantView(workspace,project,query,tab){
  const location=query.location===''?undefined:query.location;
  const domain=query.domain??project.domain;
  const vm=domain?await shoppingObservations({workspace,project,input:{tab,domain,location,before_id:query.before_id}}):
    {state:'empty',message:'Enter a merchant domain to review paid Shopping observations for this project.'};
  const places=countryOptions();
  if(Number.isSafeInteger(Number(location))&&Number(location)>0&&!merchantCountries.has(Number(location)))
    places.push({value:Number(location),label:locationName(location)});
  // The read-only form cannot queue a pull, even on a request carrying an old action.
  const tabs=[{key:'positions',label:'Keyword research',href:shoppingHref(project.id,merchantCountries.has(Number(location))?{location}:{})},
    ...(vm.tabs||[{key:tab,label:'Saved merchants',href:shoppingHref(project.id,{tab})}])];
  return {...vm,view:'ads-shopping-observations',headMethod:'get',tabs,
    headFields:[{type:'select',name:'location',label:'Saved country',value:location||'',options:[
      {value:'',label:'All, including unknown'},...places,
    ]}]};
}

registerTool('ads/pla-research', async ({ req, dfs, workspace, project, input }) => {
  const query = req?.query || {};
  const action = input.run ? String(query.action || '') : '';
  if(!project||query.project!=null&&String(project.id)!==String(query.project))
    return {state:'empty',statusCode:404,message:'Choose the business that owns these Shopping checks.'};
  if(input.tab?.startsWith('observed-'))return merchantView(workspace,project,query,input.tab);
  const keyword = input.keyword;
  const requested = query.location ?? input.location;
  let location = requested === 'unknown' ? 'unknown' : merchantLocation(requested);
  const options = [...countryOptions(), { value: 'unknown', label: 'Unknown country (older checks only)' }];
  const header = () => ({
    headMethod: 'get', headFields: [{ type: 'select', name: 'location', label: 'Shopping country', value: location, options }],
  });
  const savedMerchants = () => ({ key: savedShopping, label: 'Saved merchants', href: shoppingHref(project.id, {
    tab: savedShopping, ...(shoppingDomain(input.domain) ? { domain: input.domain } : {}),
    ...(query.location != null && merchantCountries.has(location) ? { location } : {}),
  }) });
  const firstTabs = [{ key: 'positions', label: 'Keyword research' }, savedMerchants()];
  if (!location) return { ...header(), tabs: firstTabs, state: 'error', statusCode: 400,
    message: 'Choose a supported Shopping country. No check was queued.' };
  if (!keyword) return { ...header(), state: 'empty', tabs: firstTabs,
    message: 'Enter a product keyword to queue a Google Shopping pull, or use Saved merchants to review previous paid placements for free.' };
  let notice = null;
  let posted = null;
  if (action === 'fetch' && location === 'unknown') return { ...header(), state: 'error', statusCode: 400, tabs: firstTabs,
    message: 'Older checks have no country. Choose a country to queue a new check.' };
  if (action === 'fetch') {
    const language = [2484, 2724].includes(location) ? 'es' : 'en';
    try {
      posted = await postTask(dfs, workspace.id, 'merchant/google/products',
        { keyword, location_code: location, language_code: language, depth: 40 },
        { kind: 'merchant', projectId: project.id, keyword, location, pollBase: 'merchant/google/products/task_get/advanced' });
      notice = `Shopping task posted for ${merchantCountries.get(location)} (job #${posted.jobId}). Reload after the next queue tick.`;
    } catch (e) { const n = dfsNeeds(e); if (n) return { ...header(), ...n, tabs: firstTabs }; notice = e.message; }
  }
  let allJobs = await merchantJobs(workspace, project, keyword, location);
  // Preserve old keyword deep links without treating jobs with no country as US observations.
  if (!allJobs.length && query.location == null && !action && location !== 'unknown') {
    const legacy = await merchantJobs(workspace, project, keyword, 'unknown');
    if (legacy.length) { allJobs = legacy; location = 'unknown'; }
  }
  const country = merchantCountries.get(location) || 'Unknown country';
  const computed = `Shopping country-level location is ${country}. ` +
    (location === 'unknown' ? 'These older checks have no saved country. Choose a country to request a new check. ' :
      'The queue checks for results every two minutes. Repeat requests can reuse cached provider tasks. ') +
    'History covers up to 30 jobs for this keyword and country. Prices use the reported currency without conversion.';
  const savedTab = savedMerchants();
  const job = allJobs[0] ? { ...allJobs[0], result: parseJson(allJobs[0].result) } : null;
  const rows = (job ? productItems(job) : []).map(it => ({
    rank: it.rank_absolute, type: it.type === 'google_shopping_paid' ? 'paid' : 'shopping',
    seller: it.seller || it.domain || '(unknown)', title: it.title, price: it.price ?? null, currency: merchantCurrency(it.currency),
    rating: it.product_rating?.value ?? null, reviews: it.reviews_count ?? null, url: it.shopping_url || null,
  }));
  const prices = priceSummary(rows);
  const sellers = [...new Set(rows.map(r => r.seller))];
  const collecting = job && job.state !== 'done' && job.state !== 'failed';
  const histRows = allJobs.map(j => {
    const items = productItems(j);
    const { low, high, currency } = priceSummary(items);
    return { job: j.id, country, state: j.state, fetched: j.updated_at, products: items.length,
      paid: items.filter(it => it.type === 'google_shopping_paid').length,
      sellers: new Set(items.map(it => it.seller || it.domain)).size, low, high, currency: currency || 'Unknown' };
  });
  const copies = plaCopies(allJobs);
  const plaTabs = histRows.length ? [
    { key: 'positions', label: 'Positions', count: rows.length },
    { key: 'competitors', label: 'Competitors', count: sellers.length },
    { key: 'copies', label: 'PLA copies', count: copies.length },
    { key: 'history', label: 'PLA history', count: histRows.length },
    savedTab,
  ] : firstTabs;
  const plaTab = ['competitors', 'history', 'copies'].includes(input.tab) ? input.tab : 'positions';
  const source = { name: `DataForSEO Merchant Google products (${country})`, fetchedAt: job?.updated_at ?? null,
    cost: posted?.cost ?? 0, cached: posted ? !!posted.cached : true };
  const countryLabel = { key: 'country', label: 'Country' };
  const currencyLabel = { key: 'currency', label: 'Currency' };
  if (plaTab === 'copies') {
    return {
      ...header(), tabs: plaTabs, state: copies.length ? 'ok' : 'empty',
      message: copies.length ? undefined : `No stored Shopping listings for "${keyword}" in this country yet.`,
      kpis: [
        { label: 'Distinct listings', value: copies.length, sub: `${new Set(copies.map(c => c.seller)).size} sellers` },
        { label: 'Pulls read', value: allJobs.filter(j => j.state === 'done').length, sub: country },
        { label: 'Paid listings', value: copies.filter(c => c.paid).length, sub: 'Seen in a paid placement' },
      ],
      tables: [{ title: `PLA copies for "${keyword}" (${copies.length})`, columns: [
        { key: 'seller', label: 'Seller' }, { key: 'title', label: 'Product title', link: 'url' },
        { key: 'price', label: 'Last known price', align: 'right' }, currencyLabel,
        { key: 'priceRange', label: 'Price seen' }, { key: 'kind', label: 'Type' },
        { key: 'seen', label: 'Pulls seen in', align: 'right' }, { key: 'bestRank', label: 'Best rank', align: 'right' },
        { key: 'first', label: 'First seen', kind: 'date' }, { key: 'last', label: 'Last seen', kind: 'date' },
      ], rows: copies, note: 'One row per seller, product title and currency. Regular listings are included. Paid means at least one paid placement.' }],
      source, computed,
    };
  }
  const bySeller = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.seller, row.currency]);
    if (!bySeller.has(key)) bySeller.set(key, []);
    bySeller.get(key).push(row);
  }
  const sellerRows = [...bySeller.values()].map(group => {
    const amounts = group.map(r => merchantCents(r.price)).filter(cents => cents != null);
    const ranks = group.map(r => r.rank).filter(rank => Number.isInteger(rank) && rank > 0);
    return {
      seller: group[0].seller, products: group.length, paid: group.filter(r => r.type === 'paid').length,
      bestRank: ranks.length ? Math.min(...ranks) : null, currency: group[0].currency || 'Unknown',
      avgPrice: amounts.length ? Math.round(amounts.reduce((a, b) => a + b, 0) / amounts.length) / 100 : null,
    };
  }).sort((x, y) => y.products - x.products || (x.bestRank ?? Infinity) - (y.bestRank ?? Infinity));
  const sellerTable = { title: `Sellers for "${keyword}" (${sellers.length})`, columns: [
    { key: 'seller', label: 'Seller' }, { key: 'products', label: 'Products', align: 'right' },
    { key: 'paid', label: 'Paid', align: 'right' }, { key: 'bestRank', label: 'Best rank', align: 'right' },
    { key: 'avgPrice', label: 'Avg price', align: 'right' }, currencyLabel,
  ], rows: sellerRows, note: 'A seller with several currencies appears once for each currency.' };
  const historyTable = { title: `Shopping pulls for "${keyword}" (${histRows.length})`, columns: [
    { key: 'job', label: 'Job', align: 'right' }, countryLabel, { key: 'state', label: 'State', kind: 'chip' },
    { key: 'fetched', label: 'Saved', kind: 'datetime' }, { key: 'products', label: 'Products', align: 'right' },
    { key: 'paid', label: 'Paid', align: 'right' }, { key: 'sellers', label: 'Sellers', align: 'right' },
    { key: 'low', label: 'Low price', align: 'right' }, { key: 'high', label: 'High price', align: 'right' }, currencyLabel,
  ], rows: histRows, note: 'Prices are omitted when one check contains several currencies.' };
  const products = { title: `Google Shopping results for "${keyword}"`, columns: [
    { key: 'rank', label: '#', align: 'right' }, { key: 'type', label: 'Type' }, { key: 'seller', label: 'Seller' },
    { key: 'title', label: 'Product', link: 'url' }, { key: 'price', label: 'Price', align: 'right' }, currencyLabel,
    { key: 'rating', label: 'Rating', align: 'right' }, { key: 'reviews', label: 'Reviews', align: 'right' },
  ], rows };
  const chartRows = prices.median != null && prices.currency ? rows.filter(r => merchantCents(r.price) != null) : [];
  return {
    ...header(), tabs: plaTabs,
    state: rows.length ? 'ok' : collecting ? 'collecting' : job?.result?.error ? 'error' : 'empty',
    message: notice || (job?.result?.error ? `Shopping task failed: ${job.result.error}` : rows.length ? undefined : collecting ? `Task queued (job #${job.id}). Reload after the next tick.` : job?.state === 'done' ? 'The task finished with no shopping results for this keyword.' : `No pull yet for "${keyword}".`),
    actions: !collecting && location !== 'unknown' ? [{
      label: rows.length ? `Refresh Shopping in ${country}` : `Queue Shopping pull in ${country}`,
      href: shoppingHref(project.id, { run: 1, action: 'fetch', keyword, location }),
    }] : undefined,
    kpis: [
      { label: 'Products', value: rows.length, sub: `${rows.filter(r => r.type === 'paid').length} paid` },
      { label: 'Sellers', value: sellers.length, sub: sellers.slice(0, 3).join(', ') },
      { label: 'Price range', value: prices.range, sub: prices.median != null ? `Median ${prices.currency || ''} ${prices.median.toFixed(2)}` : '' },
      { label: 'Task', value: job ? job.state : 'none', sub: job ? `${country} · job #${job.id}` : country },
    ],
    charts: plaTab === 'positions' && chartRows.length > 2 ? [{
      id: 'prices', type: 'bar', title: `Prices by result rank (${prices.currency})`, labels: chartRows.map(r => `#${r.rank}`),
      datasets: [{ label: prices.currency, data: chartRows.map(r => merchantCents(r.price) / 100) }], height: 70,
    }] : undefined,
    tables: [plaTab === 'history' ? historyTable : plaTab === 'competitors' ? sellerTable : products],
    source, computed,
  };
});
