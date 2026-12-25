// Quick checks (quick-tools), 2026-10-01: one-page answers that need no setup.
//   seo/serp-simulator     snippet preview with pixel-width truncation (own fetch only, $0)
//   seo/serp-checker       live top 100 for one keyword (one priced SERP call, cached 1 day)
//   seo/rank-checker       where a domain ranks for up to 20 keywords (one priced SERP call per keyword, cached 1 day)
//   seo/sitemap-generator  XML sitemap from our own latest crawl (indexable 200 HTML pages, canonical to self)
//   local/gbp-description  Claude drafts a 750-char GBP description, run through the publish gate + gbp-bible rules
//   local/review-link      the direct Google review link + QR for each project's profile
//
// Cost rule: a paid call needs the page's own Run button (input.run AND f=1). A bare ?run=1 (the header form, an
// old bookmark) shows the priced plan and whatever is cached, at $0. Both SERP tools build the same task, so a
// keyword checked on one page is free on the other for a day.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { PRICE_ESTIMATE, DataForSeoError } from '../data/dataforseo.js';
import { locationName, LANGUAGE } from '../data/locations.js';
import { peek, guard, cleanDomain, sourceOf } from './seo.js';
import { parsePositions, domainMatches, normalizeDomain, ownOrganic } from '../engines/ranktrack.js';
import { resolveGotoUrlsFor, exactPageUrl, shownPageUrl, isGotoUrl, HIDDEN_PAGE } from '../data/goto-links.js';
import { fetchPage, parsePage } from '../engines/crawler.js';
import * as px from '../engines/serp-pixels.js';
import { isConfigured as claudeReady, needsClaude, complete as claudeComplete, parseJsonLoose } from '../integrations/claude.js';
import { prePublishQA, loadFacts } from '../harvest/qa.js';
import { licencesFor } from '../engines/brand-voice.js';
import { latestSnapshot, businessFor } from './local.js';
import { priceHint, showPrices } from '../simple/prices.js';

export const deps = {
  fetchPage: (url, opts) => fetchPage(url, opts),
  claude: (args) => claudeComplete(args),
  gotoFetch: undefined, // resolves Google goto links (D-473); undefined = the global fetch
};

// D-473: our own hit in a goto-wrapped SERP holds only our site root. On an explicit Run, one request per keyword
// turns it into the exact page; a plain page load only reads this process's cache of resolved links (no request).
async function resolveOwnHit(result, domain, run) {
  const own = result && domain ? ownOrganic(result, domain) : null;
  if (own) await resolveGotoUrlsFor([own], { limit: 1, fetchImpl: deps.gotoFetch, cacheOnly: !run });
}
// The URL cell of our hit: the page, or "<site> · page hidden by Google" (plain text, no link).
const ownUrlCell = (p) => p.url || (p.siteUrl ? shownPageUrl({ url: p.siteUrl, url_exact: false, domain: normalizeDomain(hostOf(p.siteUrl)) }) : null);

export const SERP_ADV = 'serp/google/organic/live/advanced';
export const GBP_INFO = 'business_data/google/my_business_info/live';
const SERP_TTL = 1;
const MAX_KEYWORDS = 20;
const price = (endpoint) => PRICE_ESTIMATE[endpoint] ?? 0.05;
const usd = (n) => `$${(Math.round(Number(n || 0) * 10000) / 10000).toFixed(n && n < 0.01 ? 4 : 3)}`;
const explicitRun = (req, input) => !!input.run && String(req?.query?.f || '') === '1';
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const here = path.dirname(fileURLToPath(import.meta.url));

function needProject() {
  return { state: 'empty', message: 'Create a project first. This tool works on one site or business per project.', actions: [{ label: 'New project', href: '/projects/new' }] };
}

// ---------- SERP task + parsing (shared by serp-checker and rank-checker) ----------
export function serpTask(keyword, locationCode, device) {
  return { keyword: String(keyword || '').trim().toLowerCase(), location_code: Number(locationCode), language_code: LANGUAGE, device: device === 'mobile' ? 'mobile' : 'desktop', depth: 100 };
}

export const FEATURE_LABELS = {
  ai_overview: 'AI overview', featured_snippet: 'Featured snippet', local_pack: 'Local pack', map: 'Map', people_also_ask: 'People also ask',
  video: 'Video', images: 'Images', top_stories: 'Top stories', knowledge_graph: 'Knowledge panel', paid: 'Ads', shopping: 'Shopping',
  related_searches: 'Related searches', people_also_search: 'People also search', twitter: 'X posts', perspectives: 'Perspectives',
  discussions_and_forums: 'Discussions and forums', short_videos: 'Short videos', recipes: 'Recipes', jobs: 'Jobs', events: 'Events',
  hotels_pack: 'Hotels', top_sights: 'Top sights', scholarly_articles: 'Scholarly articles', answer_box: 'Answer box', carousel: 'Carousel',
  local_services: 'Local services ads', google_reviews: 'Reviews', find_results_on: 'Find results on', math_solver: 'Math solver',
};
const featureLabel = (t) => FEATURE_LABELS[t] || String(t).replace(/_/g, ' ');

function hostOf(url) { try { return new URL(url).hostname; } catch { return ''; } }

// Every SERP element as a table row, plus a per-type feature summary. `ours` = the element belongs to the domain.
export function serpRows(result, domain) {
  const items = Array.isArray(result?.items) ? result.items : [];
  const rows = items.map((it) => {
    const d = normalizeDomain(it.domain || hostOf(it.url));
    const isOurs = !!domain && (domainMatches(d, domain) || (Array.isArray(it.items) && it.items.some((x) => domainMatches(x.domain || hostOf(x.url), domain))));
    return {
      position: it.type === 'organic' ? it.rank_group ?? null : null,
      absolute: it.rank_absolute ?? null,
      type: it.type === 'organic' ? 'organic' : featureLabel(it.type),
      title: it.title || (Array.isArray(it.items) ? `${it.items.length} item(s)` : null),
      // D-473: a goto-wrapped result whose page is not known shows "<site> · page hidden by Google", never its home page.
      url: shownPageUrl(it),
      exact: !!exactPageUrl(it),
      domain: d || null,
      ours: isOurs ? 'ours' : null,
    };
  });
  const counts = new Map();
  for (const it of items) if (it.type !== 'organic') counts.set(it.type, (counts.get(it.type) || 0) + 1);
  for (const t of result?.item_types || []) if (t !== 'organic' && !counts.has(t)) counts.set(t, 0);
  const features = [...counts.entries()].map(([type, n]) => ({ type, feature: featureLabel(type), elements: n || null, ours: rows.some((r) => r.ours && r.type === featureLabel(type)) ? 'ours' : null }));
  return { rows, features };
}

function dfsError(e) {
  return e instanceof DataForSeoError || e?.code === 'needs_credentials' || e?.code === 'cap_reached';
}

// ---------- 1. SERP Snippet Preview ----------
let pixelSource = null;
function pixelScript() {
  if (pixelSource == null) pixelSource = fs.readFileSync(path.join(here, '..', 'engines', 'serp-pixels.js'), 'utf8').replace(/^export /gm, '');
  return pixelSource;
}

registerTool('seo/serp-simulator', async ({ req, input }) => {
  const qy = req?.query || {};
  let title = String(qy.title ?? '').slice(0, 300);
  let description = String(qy.description ?? '').slice(0, 1000);
  let shownUrl = String(qy.surl ?? '').trim().slice(0, 500);
  const keyword = String(input.keyword || '').slice(0, 120);
  let fetched = null;
  let fetchError = null;
  if (input.url && !title && !description) {
    const page = await deps.fetchPage(input.url, { timeoutMs: 12000 });
    if (page?.html && page.status >= 200 && page.status < 300) {
      const p = parsePage(page.html, page.finalUrl || input.url);
      title = p.title || '';
      description = p.metaDescription || '';
      fetched = { status: page.status, finalUrl: page.finalUrl || input.url, at: new Date() };
      if (!description) fetchError = 'The page has no meta description, so Google writes its own snippet from the page text. Type one below to preview it.';
    } else {
      fetchError = `Could not read ${input.url}: ${page?.error || `HTTP ${page?.status ?? 'error'}`}. Type the title and description below instead.`;
    }
    if (!shownUrl) shownUrl = fetched?.finalUrl || input.url;
  }
  if (!shownUrl && input.url) shownUrl = input.url;
  const desktop = px.measureSnippet({ title, description }, 'desktop');
  const mobile = px.measureSnippet({ title, description }, 'mobile');
  const has = !!(title || description);
  const tone = (m) => (m.truncated ? 'cut' : 'fits');
  return {
    state: has ? 'ok' : 'empty',
    message: has ? (fetchError || undefined) : (fetchError || 'Enter a URL to read its title and meta description, or type them below. The preview updates as you type; no data call is made.'),
    kpis: has ? [
      { label: 'Title width', value: `${Math.round(desktop.title.fullWidth)} px`, sub: `${desktop.title.chars} chars · limit about ${desktop.title.limit} px · ${tone(desktop.title)}` },
      { label: 'Description (desktop)', value: `${Math.round(desktop.description.fullWidth)} px`, sub: `${desktop.description.chars} chars · limit about ${desktop.description.limit} px · ${tone(desktop.description)}` },
      { label: 'Description (mobile)', value: `${Math.round(mobile.description.fullWidth)} px`, sub: `limit about ${mobile.description.limit} px · ${tone(mobile.description)}` },
    ] : [],
    view: 'seo-serp-simulator',
    extra: {
      title, description, shownUrl, keyword, desktop, mobile, fetched,
      crumb: px.breadcrumb(shownUrl),
      html: {
        dTitle: px.boldTerms(desktop.title.text, ''), mTitle: px.boldTerms(mobile.title.text, ''),
        dDesc: px.boldTerms(desktop.description.text, keyword), mDesc: px.boldTerms(mobile.description.text, keyword),
      },
      script: pixelScript(),
    },
    source: { name: fetched ? `Own fetch of ${fetched.finalUrl} (HTTP ${fetched.status}) + Arial width table` : 'Typed text + Arial width table (no data call)', fetchedAt: fetched?.at || new Date(), cost: 0, cached: false },
    computed: `Pixel width = sum of Arial advance widths (1/1000 em, the Helvetica-metric table) x font size: titles at ${px.SERP_LIMITS.title.font}px against about ${px.SERP_LIMITS.title.desktop}px, descriptions at ${px.SERP_LIMITS.description.font}px against about ${px.SERP_LIMITS.description.desktop}px on desktop and ${px.SERP_LIMITS.description.mobile}px on mobile. When text is wider, it is cut at the last word that fits with "${px.ELLIPSIS}". Query words (3+ letters) are bolded in the description the way Google bolds matches. These are estimates: Google can rewrite titles and snippets, and it changes fonts and widths without notice. The URL line is the host plus path segments.`,
  };
});

// ---------- 2. SERP Checker ----------
registerTool('seo/serp-checker', guard(async ({ req, input, dfs, project }) => {
  const keyword = String(input.keyword || '').trim();
  const domain = cleanDomain(input.domain || project?.domain || '');
  const unit = price(SERP_ADV);
  const where = `${locationName(input.location)}, ${input.device}`;
  if (!keyword) {
    return { state: 'empty', message: `Enter a keyword, a location and a device. One live SERP call (top 100, ${where})${priceHint(unit, req.auth, { bare: true, sep: ' costs' })}; a plain page load only reads what was fetched in the last day.`, view: 'seo-serp-checker', extra: { input, unit } };
  }
  const task = serpTask(keyword, input.location, input.device);
  const run = explicitRun(req, input);
  const fresh = run && String(req?.query?.fresh || '') === '1'; // ---- r12-seo ---- BQ-36: "Check again" skips the day cache
  let res = fresh ? null : await peek(SERP_ADV, task);
  if (!res && !run) {
    return {
      state: 'empty',
      message: `Not fetched yet: "${task.keyword}" in ${where}. One live SERP call${priceHint(unit, req.auth, { bare: true, sep: ', ', prefix: 'estimated' })}. Press Run to spend it; the answer is cached for a day.`,
      kpis: [...(showPrices(req.auth) ? [{ label: 'Estimated cost', value: usd(unit), sub: `1 call · ${SERP_ADV}` }] : []), { label: 'Depth', value: 100, sub: 'organic results requested' }],
      view: 'seo-serp-checker', extra: { input, unit, needRun: true },
      source: { name: 'not fetched (press Run)', fetchedAt: null, cost: 0, cached: false },
    };
  }
  if (!res) res = await dfs.call(SERP_ADV, task, { ttlDays: SERP_TTL, ...(fresh ? { force: true } : {}) });
  const result = res.result?.[0] || {};
  await resolveOwnHit(result, domain, run);
  const { rows, features } = serpRows(result, domain);
  const pos = parsePositions(result, domain);
  const organic = rows.filter((r) => r.type === 'organic');
  const ourRows = rows.filter((r) => r.ours);
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : `Google returned no results for "${task.keyword}" in ${where}.`,
    verdict: domain ? (pos.position ? { label: `${domain} at #${pos.position}`, tone: pos.position <= 3 ? 'good' : pos.position <= 10 ? 'warn' : 'muted' } : { label: `${domain} not in the top 100`, tone: 'bad' }) : undefined,
    kpis: [
      { label: domain ? `${domain} position` : 'Your position', value: pos.position ?? (domain ? '>100' : '—'), sub: ownUrlCell(pos) || (domain ? 'organic, rank among organic results' : 'no project domain') },
      { label: 'Organic results', value: organic.length, sub: `of ${rows.length} SERP elements` },
      { label: 'SERP features', value: features.length, sub: features.slice(0, 4).map((f) => f.feature).join(', ') || 'none' },
      { label: 'Your elements', value: ourRows.length, sub: ourRows.length ? [...new Set(ourRows.map((r) => r.type))].join(', ') : 'none on this page' },
    ],
    tables: [
      { title: `Results for "${task.keyword}" (${where})`, columns: [{ key: 'absolute', label: 'Row', align: 'right' }, { key: 'position', label: 'Organic pos', align: 'right' }, { key: 'type', label: 'Type' }, { key: 'title', label: 'Title' }, { key: 'url', label: 'URL', kind: 'url' }, { key: 'domain', label: 'Domain' }, { key: 'ours', label: 'Ours', kind: 'chip' }], rows, note: 'Row = absolute order on the page (features included); Organic pos = rank among organic results only.' },
      { title: 'SERP features', columns: [{ key: 'feature', label: 'Feature' }, { key: 'elements', label: 'Elements', align: 'right' }, { key: 'ours', label: 'Ours', kind: 'chip' }], rows: features, note: features.length ? undefined : 'No features: ten blue links.' },
    ],
    view: 'seo-serp-checker', extra: { input, unit, domain },
    source: sourceOf(`DataForSEO live SERP advanced (${where}, depth 100)`, [res]),
    computed: `One serp/google/organic/live/advanced call (keyword lower-cased, location ${input.location}, language ${LANGUAGE}, ${task.device}, depth 100), cached 1 day and shared with the Keyword Rank Checker. Organic position = rank_group of the first organic item whose domain equals ${domain || 'the project domain'} (www ignored, subdomains do not count). Features = every non-organic element type in the response, counted. ${showPrices(req.auth) ? `Price before Run = DataForSEO list price ${usd(unit)} per call; the cost shown is read from the response (0 when served from cache).` : ''}`,
  };
}));

// ---------- 3. Keyword Rank Checker ----------
export function parseKeywordList(raw) {
  const seen = new Set();
  const out = [];
  for (const k of String(raw || '').split(/[\r\n,]+/)) {
    const v = k.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!v || seen.has(v)) continue;
    seen.add(v); out.push(v);
  }
  return { keywords: out.slice(0, MAX_KEYWORDS), dropped: Math.max(0, out.length - MAX_KEYWORDS) };
}

// One keyword's row from its SERP result (null result = not fetched).
export function rankRow(keyword, result, domain) {
  if (!result) return { keyword, position: null, positionText: 'not fetched', url: null, top1: null, features: [], status: 'not fetched' };
  const p = parsePositions(result, domain);
  return {
    keyword,
    position: p.position,
    positionText: p.position != null ? String(p.position) : '>100',
    url: ownUrlCell(p),
    top1: p.top10[0]?.domain || null,
    features: p.features.map(featureLabel),
    status: '',
  };
}

registerTool('seo/rank-checker', guard(async ({ req, input, dfs, project }) => {
  const domain = cleanDomain(input.domain || project?.domain || '');
  const { keywords, dropped } = parseKeywordList(req?.query?.keywords);
  const unit = price(SERP_ADV);
  const where = `${locationName(input.location)}, ${input.device}`;
  const base = { view: 'seo-rank-checker', extra: { input, unit, keywords, domain, max: MAX_KEYWORDS, project } };
  if (!domain || !keywords.length) {
    return { ...base, state: 'empty', message: `Paste up to ${MAX_KEYWORDS} keywords (one per line) and a domain. Each keyword is one live SERP call (top 100, ${where})${priceHint(unit, req.auth, { bare: true, sep: ' at' })}; the total is shown before you Run.` };
  }
  const tasks = keywords.map((k) => ({ keyword: k, task: serpTask(k, input.location, input.device) }));
  const hits = await Promise.all(tasks.map((t) => peek(SERP_ADV, t.task)));
  const missing = tasks.filter((_, i) => !hits[i]);
  const estimate = missing.length * unit;
  const run = explicitRun(req, input);
  const results = hits.slice();
  const errors = {};
  if (run && missing.length) {
    for (let i = 0; i < tasks.length; i += 5) {
      await Promise.all(tasks.slice(i, i + 5).map(async (t, j) => {
        const idx = i + j;
        if (results[idx]) return;
        try { results[idx] = await dfs.call(SERP_ADV, t.task, { ttlDays: SERP_TTL }); } catch (e) {
          if (e?.code === 'needs_credentials' || e?.code === 'cap_reached') throw e;
          errors[idx] = e.message;
        }
      }));
    }
  }
  for (const r of results) await resolveOwnHit(r?.result?.[0] || null, domain, run);
  const rows = tasks.map((t, i) => {
    const r = rankRow(t.keyword, results[i]?.result?.[0] || null, domain);
    if (errors[i]) r.status = `error: ${errors[i]}`;
    else if (results[i]) r.status = results[i].cached ? 'cached' : 'fetched';
    return r;
  });
  const fetchedRows = rows.filter((r) => r.status === 'cached' || r.status === 'fetched');
  const ranked = fetchedRows.filter((r) => r.position != null);
  const stillMissing = rows.filter((r) => r.status === 'not fetched').length;
  return {
    ...base,
    state: fetchedRows.length ? 'ok' : 'empty',
    message: fetchedRows.length ? (stillMissing ? `${stillMissing} keyword(s) not fetched yet: Run${priceHint(stillMissing * unit, req.auth, { bare: true, sep: ' costs' })}.` : undefined) : `Ready: ${missing.length} live SERP call(s) for ${domain} in ${where}${priceHint(estimate, req.auth, { bare: true, sep: ', ', prefix: 'estimated' })}. Press Run to spend it; results are cached for a day.`,
    kpis: [
      { label: 'Keywords', value: keywords.length, sub: dropped ? `${dropped} over the ${MAX_KEYWORDS} limit dropped` : `max ${MAX_KEYWORDS}` },
      { label: 'Ranked in top 100', value: fetchedRows.length ? ranked.length : '—', sub: `${ranked.filter((r) => r.position <= 10).length} in the top 10 · ${ranked.filter((r) => r.position <= 3).length} in the top 3` },
      { label: 'Average position', value: ranked.length ? Math.round((ranked.reduce((n, r) => n + r.position, 0) / ranked.length) * 10) / 10 : '—', sub: 'over ranked keywords only' },
      ...(showPrices(req.auth) ? [{ label: stillMissing ? 'Run would cost' : 'Cost', value: usd(stillMissing ? stillMissing * unit : results.reduce((n, r) => n + (Number(r?.cost) || 0), 0)), sub: stillMissing ? `${stillMissing} x ${usd(unit)} list price` : 'read from the responses' }] : []),
    ],
    tables: [{
      title: `${domain} in ${where}`,
      columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'positionText', label: 'Position', align: 'right' }, { key: 'url', label: 'Ranking URL', kind: 'url' }, { key: 'top1', label: '#1 result' }, { key: 'features', label: 'SERP features', kind: 'chip' }, { key: 'status', label: 'Status' }],
      rows,
      note: 'Position = organic rank among organic results (depth 100). ">100" = fetched, not in the top 100.',
    }],
    source: sourceOf(`DataForSEO live SERP advanced (${where}, depth 100)`, results),
    computed: `One serp/google/organic/live/advanced call per keyword (lower-cased, deduplicated, at most ${MAX_KEYWORDS}; location ${input.location}, ${input.device}, depth 100), cached 1 day and shared with the SERP Checker. Position = rank_group of the first organic item whose domain equals ${domain} (www ignored, subdomains do not count). #1 result = the domain of the first organic item. ${showPrices(req.auth) ? `Price before Run = uncached keywords x ${usd(unit)} list price; the cost shown after is read from the responses.` : ''} Nothing is tracked until you press "Track these".`,
  };
}));

// ---------- 4. Sitemap Generator ----------
const normForCompare = (u) => String(u || '').trim().replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();

// Rows from crawl_pages -> the URLs that belong in a sitemap: HTTP 200, HTML, not redirected, not noindex,
// canonical absent or pointing at itself. Deduplicated, sorted by depth then URL.
export function sitemapEntries(rows) {
  const seen = new Set();
  const out = [];
  const sorted = [...(rows || [])].sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0) || String(a.url).localeCompare(String(b.url)));
  for (const r of sorted) {
    if (Number(r.status) !== 200) continue;
    if (r.content_type && !String(r.content_type).includes('html')) continue;
    if (Number(r.noindex)) continue;
    if (r.final_url && normForCompare(r.final_url) !== normForCompare(r.url)) continue;
    if (r.canonical && normForCompare(r.canonical) !== normForCompare(r.url)) continue;
    const key = normForCompare(r.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ loc: r.url, lastmod: r.lastmod ? new Date(r.lastmod).toISOString().slice(0, 10) : null, depth: r.depth ?? null, title: r.title || null });
  }
  return out;
}

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export function sitemapXml(entries) {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'];
  for (const e of entries) lines.push(`  <url><loc>${xmlEsc(e.loc)}</loc>${e.lastmod ? `<lastmod>${e.lastmod}</lastmod>` : ''}</url>`);
  lines.push('</urlset>');
  return `${lines.join('\n')}\n`;
}

export async function projectSitemap(projectId) {
  const crawl = await one('SELECT id, finished_at, pages_crawled FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [projectId]);
  if (!crawl) return { crawl: null, entries: [], scanned: 0 };
  const rows = await q('SELECT url, final_url, status, content_type, canonical, noindex, depth, title FROM crawl_pages WHERE crawl_id = ?', [crawl.id]);
  return { crawl, entries: sitemapEntries(rows), scanned: rows.length };
}

registerTool('seo/sitemap-generator', async ({ project }) => {
  if (!project) return needProject();
  const { crawl, entries, scanned } = await projectSitemap(project.id);
  if (!crawl) {
    return { state: 'empty', message: `No completed crawl of ${project.domain} yet. Run Site Audit first; the sitemap is built from what our crawler saw.`, actions: [{ label: 'Open Site Audit', href: `/seo/site-audit?project=${project.id}` }] };
  }
  const xml = sitemapXml(entries);
  const finished = crawl.finished_at ? new Date(crawl.finished_at) : null;
  return {
    state: entries.length ? 'ok' : 'empty',
    message: entries.length ? undefined : `The crawl finished but none of its ${scanned} pages qualify (HTTP 200 HTML, indexable, canonical to itself).`,
    kpis: [
      { label: 'URLs in sitemap', value: entries.length, sub: `of ${scanned} crawled` },
      { label: 'Left out', value: scanned - entries.length, sub: 'non-200, redirected, noindex, canonical elsewhere, non-HTML or duplicate' },
      { label: 'Crawl', value: `#${crawl.id}`, sub: finished ? `finished ${finished.toISOString().slice(0, 16).replace('T', ' ')} UTC` : '' },
      { label: 'File size', value: `${Math.ceil(Buffer.byteLength(xml) / 1024)} KB`, sub: 'limit 50,000 URLs / 50 MB per file' },
    ],
    tables: [{ title: 'URLs', columns: [{ key: 'loc', label: 'URL', kind: 'url' }, { key: 'title', label: 'Title' }, { key: 'depth', label: 'Depth', align: 'right' }, { key: 'lastmod', label: 'Last modified' }], rows: entries }],
    view: 'seo-sitemap-generator',
    extra: { xml, xmlHref: `/x/sitemap/${project.id}.xml`, count: entries.length },
    source: { name: `RankHub crawler (crawl #${crawl.id})`, fetchedAt: finished || new Date(), cost: 0, cached: true },
    computed: 'From the latest completed Site Audit crawl: a page is included when it answered HTTP 200 with an HTML content type, was not redirected, has no noindex robots meta, and its canonical is absent or equal to its own URL (trailing slash and case ignored). Duplicates are removed and the list is ordered by click depth, then URL. lastmod is written only when a modified date is known; the crawler does not record one today, so it is left out rather than guessed.',
  };
});

// ---------- 5. GBP Description Writer ----------
export const GBP_DESC_MAX = 750;
export const GBP_DESC_LEAD = 250;
const CAPS_OK = new Set(['HVAC', 'EPDM', 'USA', 'LLC', 'TPO', 'PVC', 'REALTOR', 'REALTORS', 'MLS', 'FHA', 'USDA', 'ADA', 'OSHA', 'GAF', 'NRCA', 'BBB']);
const STOP = new Set('the and for with our your you are from that this have has will can all any into over more most their them they its it’s it\'s also than then when what who how why where which about across near each every been being both into onto upon out off per via was were not but too very just only own same such'.split(' '));

// gbp-bible checks for a profile description (BIBLE:B4.1): length, no URLs, no phone numbers, no promotional
// ALL CAPS, no keyword stuffing, strongest facts in the first 250 characters.
export function descriptionChecks(text, { name = '', category = '' } = {}) {
  const s = String(text || '');
  const blocks = []; const warnings = [];
  const n = [...s].length;
  if (n > GBP_DESC_MAX) blocks.push({ id: 'BIBLE:B4.1', message: `${n} characters; Google allows ${GBP_DESC_MAX}.` });
  if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|pro|co|us|io|info|biz|services)\b/i.test(s)) blocks.push({ id: 'BIBLE:B4.1', message: 'A URL or domain is in the description. Descriptions take no links.' });
  if (/(?:\+?1[\s.-]?)?\(?[2-9]\d{2}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/.test(s)) blocks.push({ id: 'BIBLE:B4.1', message: 'A phone number is in the description. The profile phone field carries it.' });
  if (/<[a-z][^>]*>/i.test(s)) blocks.push({ id: 'BIBLE:B4.1', message: 'HTML in the description.' });
  const caps = [...new Set((s.match(/\b[A-Z]{4,}\b/g) || []).filter((w) => !CAPS_OK.has(w)))];
  if (caps.length) blocks.push({ id: 'BIBLE:B1.2', message: 'Promotional ALL CAPS.', evidence: caps.slice(0, 5) });
  if (/\$\s?\d|\b\d{1,3}\s?% off\b|\b(?:discount|coupon|sale ends|limited time|call now|act now|best price|cheapest)\b/i.test(s)) blocks.push({ id: 'BIBLE:B4.1', message: 'Promotions or prices belong in posts and offers, not the description.' });
  const words = s.toLowerCase().match(/[a-z][a-z'’-]{3,}/g) || [];
  const freq = new Map();
  for (const w of words) if (!STOP.has(w)) freq.set(w, (freq.get(w) || 0) + 1);
  const heavy = [...freq.entries()].filter(([, c]) => c >= 5).map(([w, c]) => `${w} x${c}`);
  const bi = new Map();
  for (let i = 0; i + 1 < words.length; i++) { if (STOP.has(words[i]) || STOP.has(words[i + 1])) continue; const k = `${words[i]} ${words[i + 1]}`; bi.set(k, (bi.get(k) || 0) + 1); }
  const heavyBi = [...bi.entries()].filter(([, c]) => c >= 3).map(([w, c]) => `"${w}" x${c}`);
  if (heavy.length || heavyBi.length) blocks.push({ id: 'BIBLE:B6', message: 'Keyword stuffing: a word or phrase repeats too often.', evidence: [...heavyBi, ...heavy].slice(0, 5) });
  const lead = s.slice(0, GBP_DESC_LEAD).toLowerCase();
  const nameHit = name && lead.includes(String(name).toLowerCase().split(/\s+/)[0]);
  const catHit = category && String(category).toLowerCase().split(/\s+/).some((w) => w.length > 3 && lead.includes(w));
  if ((name || category) && !nameHit && !catHit) warnings.push({ id: 'LEAD-250', message: `Neither the business name nor the category appears in the first ${GBP_DESC_LEAD} characters (the part shown before "More").` });
  if (n < 250) warnings.push({ id: 'LENGTH', message: `Only ${n} characters; most of the 750 is unused.` });
  return { ok: blocks.length === 0, blocks, warnings, chars: n };
}

// Gate = the shared publish gate (channel gbp) + the description checks. Post-only rules (photo, offer dates) are
// dropped because a description is not a post.
export function gateDescription(text, ctx = {}) {
  const qa = prePublishQA({ channel: 'gbp', profile: 'description', text }, ctx.project ? { project: ctx.project } : {});
  const POST_ONLY = new Set(['BIBLE:B1.5', 'BIBLE:B1.3']);
  const own = descriptionChecks(text, ctx);
  const blocks = [...qa.blocks.filter((b) => !POST_ONLY.has(b.id)).map((b) => ({ id: b.id, message: b.message, evidence: b.evidence })), ...own.blocks];
  const warnings = [...qa.warnings.filter((w) => !POST_ONLY.has(w.id)).map((w) => ({ id: w.id, message: w.message })), ...own.warnings];
  return { ok: blocks.length === 0, blocks, warnings, failing: [...new Set(blocks.map((b) => b.id))], chars: own.chars };
}

// The facts Claude is allowed to use. Only what the stored profile, the project and the owner's notes say.
export function descriptionFacts(project, profile, notes = '') {
  const p = profile || {};
  const biz = businessFor(project, {}, profile ? { data: { profile } } : null);
  const facts = loadFacts();
  const svc = [].concat(p.attributes?.service_options || [], p.attributes?.available_attributes?.service_options || []).filter((x) => typeof x === 'string');
  const out = [
    ['Business name', biz.name],
    ['Primary category', p.category || null],
    ['Other categories', (p.additional_categories || []).join(', ') || null],
    ['City', biz.city || p.address_info?.city || null],
    ['Service area / market', locationName(project.location_code)],
    ['Service options', svc.join(', ') || null],
    ['Current description', p.description || null],
    ['Licence numbers on file', licencesFor(project, facts).map((l) => `${l.label || l.kind} ${l.number}`).join(', ') || null], // BUG-006: only this project's typed licences
    ['Owner notes', String(notes || '').trim().slice(0, 1500) || null],
  ];
  return out.filter(([, v]) => v).map(([fact, value]) => ({ fact, value }));
}

function descriptionPrompt(facts) {
  const system = `You write Google Business Profile descriptions for a local business. Rules: at most ${GBP_DESC_MAX} characters each; the first ${GBP_DESC_LEAD} characters carry the strongest facts (what the business is, the main service, where); plain sentences, no lists; no URLs, no web addresses, no phone numbers, no email; no prices, discounts or offers; no ALL CAPS words; do not repeat the same keyword over and over; no superlatives you cannot back up ("best", "#1"); use only the facts given and never invent years, awards, licences, guarantees or numbers.`;
  const user = `Facts:\n${facts.map((f) => `- ${f.fact}: ${f.value}`).join('\n')}\n\nWrite two different descriptions (variant A leads with the service, variant B leads with the area served). Return JSON only: {"variants":["...","..."]}`;
  return { system, user };
}

// BUG-034: read the variants out of a reply, and say why when there are none. Accepts {"variants":[...]} with strings
// or {text|description} objects, a bare JSON array, or an object of variant strings (A/B keys).
const variantText = (v) => (typeof v === 'string' ? v : (v && typeof v === 'object' ? (v.text || v.description || v.variant || '') : '')).toString().trim();
export function extractVariants(out) {
  const text = String(out?.text || '');
  if (!text.trim()) return { variants: [], reason: out?.truncated ? 'empty reply (stopped at the output limit)' : 'empty reply from Claude' };
  const j = parseJsonLoose(text);
  if (j == null) return { variants: [], reason: out?.truncated ? 'the reply stopped at the output limit before the JSON closed' : 'the reply was not the JSON asked for' };
  let list = Array.isArray(j) ? j : Array.isArray(j.variants) ? j.variants : (j && typeof j === 'object' ? Object.values(j).filter((v) => typeof v === 'string') : []);
  list = list.map(variantText).filter(Boolean).slice(0, 2);
  return list.length ? { variants: list, reason: null } : { variants: [], reason: 'the JSON held no description text' };
}

export async function draftDescriptions(facts, ctx, call = (a) => deps.claude(a)) {
  const { system, user } = descriptionPrompt(facts);
  const attempts = [];
  const ask = async (u, maxTokens) => {
    let out;
    try { out = await call({ system, user: u, maxTokens }); } catch (e) { out = { text: '', error: String(e?.message || e).slice(0, 200) }; }
    const ex = out.error ? { variants: [], reason: `Claude call failed: ${out.error}` } : extractVariants(out);
    attempts.push({ reason: ex.reason, variants: ex.variants.length, truncated: !!out.truncated });
    return { out, ...ex };
  };
  let r = await ask(user, 1200);
  let out = r.out;
  let variants = r.variants;
  let gates = variants.map((v) => gateDescription(v, ctx));
  let retried = false;
  const usage = { input: out.usage?.input ?? 0, output: out.usage?.output ?? 0 };
  // One retry, only when it can change the outcome: a gate block (named back to Claude), a cut-off reply (more room),
  // or a reply that was not JSON. A failed call is not retried; the reason is returned instead of a silent 0.
  const fixable = variants.length ? gates.some((g) => !g.ok) : !/^Claude call failed/.test(r.reason || '');
  if (fixable) {
    retried = true;
    const why = variants.length ? gates.map((g, i) => (g.ok ? null : `Variant ${i ? 'B' : 'A'}: ${g.blocks.map((b) => b.message).join(' ')}`)).filter(Boolean).join('\n') : `${r.reason}.`;
    const lead = variants.length ? 'Your previous drafts were rejected by the publish gate' : 'Your previous reply could not be used';
    const again = await ask(`${user}\n\n${lead}:\n${why}\nWrite both again without those problems. Return JSON only, no other text.`, out.truncated ? 2400 : 1200);
    usage.input += again.out.usage?.input ?? 0; usage.output += again.out.usage?.output ?? 0;
    if (again.variants.length) { variants = again.variants; gates = variants.map((v) => gateDescription(v, ctx)); out = again.out; r = again; }
  }
  const reason = variants.length ? null : attempts.map((a) => a.reason).filter(Boolean).pop() || 'no description returned';
  if (reason) console.warn(`[gbp-description] 0 variants after ${attempts.length} call(s): ${attempts.map((a) => a.reason).join(' | ')}`);
  return { variants: variants.map((text, i) => ({ label: i ? 'Variant B (area first)' : 'Variant A (service first)', text, lead: text.slice(0, GBP_DESC_LEAD), rest: text.slice(GBP_DESC_LEAD), gate: gates[i] })), usage, model: out.model || null, retried, reason, attempts };
}

registerTool('local/gbp-description', async ({ req, input, workspace, project }) => {
  if (!project) return needProject();
  const qy = req?.query || {};
  const notes = String(qy.notes || '').slice(0, 1500);
  const snap = await latestSnapshot(project.id);
  const profile = snap?.data?.profile || null;
  const facts = descriptionFacts(project, profile, notes);
  const ctxGate = { name: facts.find((f) => f.fact === 'Business name')?.value || '', category: profile?.category || '', project };
  const factsTable = { title: 'Facts Claude may use', columns: [{ key: 'fact', label: 'Fact' }, { key: 'value', label: 'Value' }], rows: facts, note: profile ? `From the GBP snapshot of ${new Date(snap.fetchedAt).toISOString().slice(0, 10)}, the project settings, data/facts.json and your notes.` : 'No GBP snapshot yet: only the project and your notes. Fetch the profile on GBP Optimization for categories and service options.' };
  const base = { view: 'local-gbp-description', tables: [factsTable], extra: { notes, profile: !!profile, project, max: GBP_DESC_MAX, lead: GBP_DESC_LEAD } };
  const computed = `One Claude call returns two variants as JSON. Each is checked by the shared publish gate (channel gbp: brand-clean lists, no phone numbers, no hard-sell, unverified domains/licences/prices) plus the description rules from gbp-bible B4.1: at most ${GBP_DESC_MAX} characters, no URLs or HTML, no phone numbers, no promotions or prices, no promotional ALL CAPS (common trade acronyms allowed), no keyword stuffing (a word 5+ times or a two-word phrase 3+ times). If any variant fails, Claude gets one retry that names the failing rules. Characters are counted as Unicode code points, as Google counts them. Drafts only: copy one into the Business Profile yourself.`;
  if (!claudeReady()) return { ...base, state: 'needs', message: 'The description writer drafts with Claude, and no key is configured. The facts it would use are listed below.', needs: needsClaude(), computed };
  let latest = null;
  let flash;
  // BUG-034: the newest attempt, kept even when it produced nothing, so its reason is shown and the same failure is
  // not paid for again: an identical request (same notes) within 30 minutes of a 0-variant attempt is not re-sent
  // unless the owner presses "Try again anyway" (retry=1).
  const lastTry = await one('SELECT id, input, data, created_at, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age FROM quick_drafts WHERE project_id = ? AND tool = "gbp-description" ORDER BY id DESC LIMIT 1', [project.id]);
  const lastData = lastTry ? parseJson(lastTry.data) || {} : {};
  const lastFailed = lastTry && !(lastData.variants || []).length ? { reason: lastData.reason || 'no description returned', at: lastTry.created_at, notes: (parseJson(lastTry.input) || {}).notes ?? '' } : null;
  let failure = null;
  if (explicitRun(req, input)) {
    const recent = lastFailed && Number(lastTry.age) < 30 * 60;
    if (recent && lastFailed.notes === notes && String(qy.retry || '') !== '1') {
      failure = { reason: lastFailed.reason, at: lastFailed.at, skipped: true };
      flash = `Not sent again: the last attempt with the same notes returned no description (${lastFailed.reason}). Change the notes, or press "Try again anyway".`;
    } else {
      const d = await draftDescriptions(facts, ctxGate);
      await q('INSERT INTO quick_drafts (workspace_id, project_id, tool, input, data) VALUES (?, ?, "gbp-description", ?, ?)', [workspace.id, project.id, JSON.stringify({ notes }), JSON.stringify(d)]);
      if (d.variants.length) flash = `Drafted ${d.variants.length} variant(s)${d.retried ? ' (one retry after the gate)' : ''}.`;
      else { failure = { reason: d.reason, at: new Date(), calls: d.attempts.length }; flash = `Drafted 0 variants: ${d.reason}. ${d.attempts.length} Claude call(s) made; pressing Draft again with the same notes will not re-send.`; }
    }
  } else if (lastFailed) failure = { reason: lastFailed.reason, at: lastFailed.at };
  const row = await one('SELECT id, data, created_at FROM quick_drafts WHERE project_id = ? AND tool = "gbp-description" AND JSON_LENGTH(JSON_EXTRACT(data, "$.variants")) > 0 ORDER BY id DESC LIMIT 1', [project.id]);
  if (row) latest = { ...parseJson(row.data), at: row.created_at, id: row.id };
  if (latest?.variants) latest.variants = latest.variants.map((v) => ({ ...v, gate: gateDescription(v.text, ctxGate) }));
  return {
    ...base,
    flash,
    state: latest?.variants?.length ? 'ok' : 'empty',
    // A failed last attempt is named here, not hidden behind "No drafts yet" (live 2026-10-12: the 10-05 attempt
    // returned nothing and the page still said there were simply no drafts).
    message: latest?.variants?.length ? undefined : failure ? `The last draft attempt (${new Date(failure.at).toISOString().slice(0, 16).replace('T', ' ')} UTC) returned no description: ${failure.reason}. Change the notes and press Draft, or press "Try again anyway".` : 'No drafts yet. Add any facts Google does not know (years in business, what you do not do, service area towns), then press Draft. One Claude call, about 2,000 tokens.',
    kpis: latest?.variants?.length ? latest.variants.map((v) => ({ label: v.label, value: `${v.gate.chars} / ${GBP_DESC_MAX}`, sub: v.gate.ok ? `passes the gate${v.gate.warnings.length ? ` · ${v.gate.warnings.length} warning(s)` : ''}` : `blocked: ${v.gate.failing.join(', ')}` })) : [],
    extra: { ...base.extra, latest, failure },
    source: { name: `Claude${latest?.model ? ` (${latest.model})` : ''} + publish gate + gbp-bible B4.1`, fetchedAt: latest?.at || new Date(), cost: 0, cached: !flash },
    computed,
  };
});

// ---------- 6. Review Link + QR ----------
export function reviewLinks({ placeId, cid } = {}) {
  const id = String(placeId || '').trim();
  const c = String(cid || '').trim();
  return {
    writeReview: id ? `https://search.google.com/local/writereview?placeid=${encodeURIComponent(id)}` : null,
    mapsCid: /^\d+$/.test(c) ? `https://maps.google.com/?cid=${c}` : null,
  };
}

async function profileIds(project) {
  const snap = await latestSnapshot(project.id);
  const p = snap?.data?.profile || {};
  const s = parseJson(project.settings) || {};
  return { placeId: p.place_id || s.place_id || null, cid: p.cid || s.cid || null, name: p.title || s.business_name || project.name, fetchedAt: snap?.fetchedAt || null };
}

registerTool('local/review-link', async ({ req, input, project, projects, dfs }) => {
  if (!project) return needProject();
  const unit = price(GBP_INFO);
  let ids = await profileIds(project);
  let fetchedNow = null;
  let error = null;
  if (!ids.placeId && explicitRun(req, input)) {
    const snap = await latestSnapshot(project.id);
    const biz = businessFor(project, {}, snap);
    if (!biz.name) error = 'No business name to look up. Set it on the project or fetch the profile on GBP Optimization.';
    else {
      try {
        const task = { keyword: biz.cid ? `cid:${biz.cid}` : biz.name, location_code: project.location_code, language_code: LANGUAGE };
        const r = await dfs.call(GBP_INFO, task, { ttlDays: 1 });
        const item = (r.result?.[0]?.items || []).find((x) => x.type === 'google_business_info') || null;
        if (!item) error = `Google returned no business for "${task.keyword}" in ${locationName(project.location_code)}. Use the exact Maps name, or set the CID on GBP Optimization.`;
        else {
          await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [project.id, JSON.stringify({ profile: item, keyword: task.keyword, cost: r.cost })]);
          fetchedNow = r;
          ids = await profileIds(project);
        }
      } catch (e) {
        if (e?.code === 'needs_credentials') return { state: 'needs', message: 'Finding the place ID needs one DataForSEO Business Data call, and no credentials are configured.', needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' }, view: 'local-review-link', extra: { links: reviewLinks({}), unit, all: [] } };
        if (!dfsError(e)) throw e;
        error = e.message;
      }
    }
  }
  const links = reviewLinks(ids);
  const all = [];
  for (const p of projects || [project]) {
    const pi = p.id === project.id ? ids : await profileIds(p);
    const l = reviewLinks(pi);
    all.push({ project: p.name, domain: p.domain, business: pi.name, placeId: pi.placeId, link: l.writeReview, mapsCid: l.mapsCid, href: `/local/review-link?project=${p.id}` });
  }
  return {
    state: links.writeReview ? 'ok' : error ? 'error' : 'empty',
    message: links.writeReview ? undefined : error || `No place ID stored for ${ids.name}. Run one Business Data lookup (my_business_info${priceHint(unit, req.auth, { bare: true, sep: ', ', prefix: 'estimated' })}) to get it; it is saved as the profile snapshot.`,
    kpis: [{ label: 'Place ID', value: ids.placeId || '—', sub: ids.fetchedAt ? `snapshot ${new Date(ids.fetchedAt).toISOString().slice(0, 10)}` : 'no snapshot' }, { label: 'CID', value: ids.cid || '—', sub: links.mapsCid ? 'Maps link available' : 'not known' }],
    tables: [{ title: 'Review links for every project', columns: [{ key: 'project', label: 'Project', link: 'href' }, { key: 'business', label: 'Business' }, { key: 'placeId', label: 'Place ID' }, { key: 'link', label: 'Review link' }], rows: all }],
    view: 'local-review-link',
    extra: { links, ids, unit, needRun: !links.writeReview && !error },
    source: { name: fetchedNow ? 'DataForSEO Business Data (my_business_info)' : 'Stored GBP snapshot', fetchedAt: fetchedNow?.fetchedAt || ids.fetchedAt || new Date(), cost: fetchedNow?.cost ?? 0, cached: !fetchedNow || !!fetchedNow.cached },
    computed: `Review link = https://search.google.com/local/writereview?placeid=<place_id>, Google's documented write-review URL; the place_id comes from the stored my_business_info snapshot (or the project settings). Maps link = https://maps.google.com/?cid=<CID> when the CID is known. g.page/r/... short links are issued in the Business Profile dashboard and cannot be derived from either ID, so none is shown. The QR code is drawn in your browser from the review link; nothing is sent anywhere. Sending review requests is done in GoHighLevel.`,
  };
});

// ---- r12-seo ----
// BQ-36: SERP history. Each priced SERP Checker call (a fresh DataForSEO response, never a cache read) is stored as a
// snapshot (serp_snapshots, migration 133): the organic top results and the feature counts. The page lists the stored
// checks for the keyword / location / device with the domain's position and its change, and the position diff per URL
// between the last two checks. Reading history is $0; "Check again" is a POST that shows its price on the button.
import { getTool as r12GetTool } from './registry.js';
export const SNAPSHOT_TOP = 20;
// D-473: a result whose page Google hid (goto link not resolved) is stored with u null and x 0. Rows are matched by page
// URL; a hidden page (and a goto link stored before the fix, new every call) by site and title instead, since many
// pages of one site (two Facebook pages, two Yelp lists) share a site root. A key seen twice in one check is numbered.
export function snapshotOf(rows) {
  return rows.filter((r) => r.type === 'organic' && r.position != null).slice(0, SNAPSHOT_TOP)
    .map((r) => ({ p: r.position, u: r.exact === false ? null : r.url, d: r.domain, t: r.title ? String(r.title).slice(0, 160) : null, ...(r.exact === false ? { x: 0 } : {}) }));
}
const snapPage = (r) => (r.u && r.x !== 0 && !isGotoUrl(r.u) ? r.u : null);
function snapKeys(list) {
  const seen = new Map();
  return list.map((r) => {
    const page = snapPage(r);
    const base = page ? `u:${normForCompare(page)}` : `s:${String(r.d || '').toLowerCase()}|${String(r.t || '').trim().toLowerCase()}`;
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return `${base}#${n}`;
  });
}
const snapUrl = (r) => snapPage(r) || (r.d ? `${r.d} · ${HIDDEN_PAGE}` : HIDDEN_PAGE);
export function snapshotDiff(newer = [], older = []) {
  const oldKeys = snapKeys(older);
  const newKeys = snapKeys(newer);
  const before = new Map(older.map((r, i) => [oldKeys[i], r.p]));
  const now = new Set(newKeys);
  const rows = newer.map((r, i) => {
    const was = before.get(newKeys[i]);
    return { position: r.p, url: snapUrl(r), domain: r.d, was: was ?? null, change: was == null ? null : was - r.p, status: was == null ? 'new' : was === r.p ? 'same' : was > r.p ? 'up' : 'down' };
  });
  older.forEach((r, i) => { if (!now.has(oldKeys[i])) rows.push({ position: null, url: snapUrl(r), domain: r.d, was: r.p, change: null, status: 'dropped out' }); });
  return rows;
}
const posOf = (snap, domain) => (domain ? (snap.find((r) => domainMatches(r.d, domain))?.p ?? null) : null);

const r12Serp = r12GetTool('seo/serp-checker');
registerTool('seo/serp-checker', async (ctx) => {
  const { req, input, workspace, project } = ctx;
  let priced = null;
  const dfs = ctx.dfs && Object.assign(Object.create(ctx.dfs), {
    call: async (endpoint, task, opts) => { const r = await ctx.dfs.call(endpoint, task, opts); if (endpoint === SERP_ADV && r && !r.cached) priced = { r, task }; return r; },
  });
  const vm = await r12Serp.handler({ ...ctx, dfs });
  const keyword = String(input.keyword || '').trim().toLowerCase();
  if (!vm || !keyword || !workspace) return vm;
  const domain = cleanDomain(input.domain || project?.domain || '');
  const device = input.device === 'mobile' ? 'mobile' : 'desktop';
  const loc = Number(input.location);
  if (priced) {
    const { rows, features } = serpRows(priced.r.result?.[0] || {}, domain);
    await q('INSERT INTO serp_snapshots (workspace_id, project_id, keyword, location_code, device, depth, cost_usd, results, features) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [workspace.id, project?.id || null, keyword.slice(0, 255), loc, device, Number(priced.task.depth) || 100, Number(priced.r.cost || 0), JSON.stringify(snapshotOf(rows)), JSON.stringify(features.map((f) => ({ type: f.type, n: f.elements })))]);
  }
  const snaps = (await q('SELECT id, checked_at, cost_usd, results, features FROM serp_snapshots WHERE workspace_id = ? AND location_code = ? AND device = ? AND keyword = ? ORDER BY checked_at DESC, id DESC LIMIT 30', [workspace.id, loc, device, keyword]))
    .map((s) => ({ ...s, results: parseJson(s.results) || [], features: parseJson(s.features) || [] }));
  const unit = price(SERP_ADV);
  const again = `?${new URLSearchParams({ ...(project ? { project: String(project.id) } : {}), keyword, location: String(loc), device, run: '1', f: '1', fresh: '1' })}`;
  const runNow = `?${new URLSearchParams({ ...(project ? { project: String(project.id) } : {}), keyword, location: String(loc), device, run: '1', f: '1' })}`;
  // The price gate before every priced check: the first one ("Run") and every later one ("Check again").
  if (vm.extra?.needRun) vm.actions = [{ label: `Run${priceHint(unit, req?.auth, { bare: true, sep: ' for' })}`, href: runNow, method: 'post' }];
  else if (vm.state === 'ok') vm.actions = [...(vm.actions || []), { label: `Check again now${priceHint(unit, req?.auth, { bare: true, sep: ' for' })}`, href: again, method: 'post' }];
  if (snaps.length) {
    const hist = snaps.map((s, i) => {
      const p = posOf(s.results, domain);
      const prev = snaps[i + 1] ? posOf(snaps[i + 1].results, domain) : undefined;
      return { checked: s.checked_at, position: p ?? (domain ? '>20' : '—'), change: prev === undefined || p == null || prev == null ? null : prev - p, top1: s.results[0]?.d || null, features: s.features.map((f) => featureLabel(f.type)).join(', ') || 'none', cost: Number(s.cost_usd) };
    });
    vm.tables = [...(vm.tables || []), {
      title: `SERP history: "${keyword}" (${snaps.length} check${snaps.length === 1 ? '' : 's'} stored)`,
      columns: [{ key: 'checked', label: 'Checked (UTC)', kind: 'datetime' }, { key: 'position', label: domain ? `${domain} position` : 'Position', align: 'right' }, { key: 'change', label: 'Change', kind: 'delta' }, { key: 'top1', label: '#1 domain' }, { key: 'features', label: 'Features' }, { key: 'cost', label: 'Cost', kind: 'usd', align: 'right' }],
      rows: hist,
      note: 'One row per priced check (cache reads are not stored). Position = organic rank among the stored top 20; Change = positions gained since the check below it.',
    }];
    if (snaps.length >= 2) vm.tables.push({ title: `Changes between the last two checks (${new Date(snaps[1].checked_at).toISOString().slice(0, 16).replace('T', ' ')} -> ${new Date(snaps[0].checked_at).toISOString().slice(0, 16).replace('T', ' ')})`, columns: [{ key: 'position', label: 'Now', align: 'right' }, { key: 'was', label: 'Before', align: 'right' }, { key: 'change', label: 'Change', kind: 'delta' }, { key: 'status', label: 'Status', kind: 'chip' }, { key: 'url', label: 'URL', kind: 'url' }, { key: 'domain', label: 'Domain' }], rows: snapshotDiff(snaps[0].results, snaps[1].results) });
  }
  vm.extra = { ...(vm.extra || {}), snapshots: snaps.length };
  return vm;
});
