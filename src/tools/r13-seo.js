// r13-seo (API backlog #9): Subfolder and URL organic reports. Wraps seo/organic-rankings: with ?subfolder=/blog/ or
// ?scope=url&url=https://site/page the page lists only the keywords whose ranking URL sits in that folder (or is that
// URL), using DataForSEO Labs ranked_keywords with a filter on ranked_serp_element.serp_item.relative_url. Without
// either parameter the original Organic Rankings page answers unchanged. Run-gated (D-402): a GET reads the cache
// only and shows the price; the Labs call is bought on a POST Run, inside the plan caps.
import { registerTool, getTool } from './registry.js';
import { labsLocation, cleanDomain, peek } from './seo.js';
import { rankedRow } from './seo-domain.js';
import { locationName, LANGUAGE } from '../data/locations.js';
import { PRICE_ESTIMATE } from '../data/dataforseo.js';
import { showPrices } from '../simple/prices.js';

export const RANKED_ENDPOINT = 'dataforseo_labs/google/ranked_keywords/live';
export const SUBFOLDER_LIMIT = 200;
const TTL_DAYS = 7;

// "/blog", "blog/", "https://site.com/blog/x" -> "/blog/" (a folder always ends with "/"). null when unusable.
export function normalizeFolder(v) {
  let s = String(v || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)+\//i.test(s)) { try { s = new URL(/^https?:/i.test(s) ? s : `https://${s}`).pathname; } catch { return null; } }
  s = `/${s.replace(/^\/+/, '')}`.replace(/[?#].*$/, '');
  if (!s.endsWith('/')) s += '/';
  if (s === '/' || s.length > 200 || /[%_\s\\]/.test(s)) return null; // LIKE wildcards and spaces are refused, not escaped
  return s;
}
// "https://www.site.com/page/?x=1" -> { domain: 'site.com', path: '/page/' }. null when not an http(s) URL.
export function splitUrl(v) {
  try {
    const u = new URL(String(v || '').includes('://') ? String(v) : `https://${v}`);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    return { domain: u.hostname.replace(/^www\./, '').toLowerCase(), path: u.pathname || '/' };
  } catch { return null; }
}
// The Labs task: the usual ranked_keywords task plus one relative_url filter.
export function scopedTask(domain, loc, { folder = null, path = null } = {}) {
  const filter = folder ? ['ranked_serp_element.serp_item.relative_url', 'like', `${folder}%`] : ['ranked_serp_element.serp_item.relative_url', '=', path];
  return { target: domain, location_code: loc, language_code: LANGUAGE, limit: SUBFOLDER_LIMIT, item_types: ['organic', 'featured_snippet', 'local_pack'], load_rank_absolute: false, order_by: ['ranked_serp_element.serp_item.etv,desc'], filters: filter };
}

const COLS = [
  { key: 'keyword', label: 'Keyword' }, { key: 'position', label: 'Position', align: 'right' }, { key: 'delta', label: 'Δ', align: 'right', kind: 'delta' },
  { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'kd', label: 'KD', align: 'right' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' },
  { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' }, { key: 'url', label: 'URL' },
];

export async function scopedOrganic({ req, input, dfs }) {
  const query = req?.query || {};
  const urlMode = String(query.scope || '') === 'url' && input.url;
  const split = urlMode ? splitUrl(input.url) : null;
  // Semrush passes subfolder as "example.com/blog/": its host wins over the project domain.
  const sfHost = !urlMode && /^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+\//i.test(String(query.subfolder || '').trim()) ? splitUrl(String(query.subfolder).trim())?.domain : null;
  const domain = split ? split.domain : sfHost || cleanDomain(input.domain);
  const folder = urlMode ? null : normalizeFolder(query.subfolder);
  const path = split ? split.path : null;
  const what = folder ? `the ${folder} folder of ${domain}` : `${domain}${path}`;
  const shell = { view: 'seo-subfolder-organic', extra: { scope: urlMode ? 'url' : 'subfolder', domain, folder: folder || String(query.subfolder || ''), url: input.url || '', location: input.location } };
  if (!domain || (!urlMode && !folder)) return { ...shell, state: 'empty', message: urlMode ? 'Enter a full page URL (https://...).' : 'Enter a domain and a folder such as /roof-repair/ (no % or _ characters).' };
  const loc = labsLocation(input.location);
  const task = scopedTask(domain, loc, { folder, path });
  const unit = PRICE_ESTIMATE[RANKED_ENDPOINT] ?? 0.02;
  const priceLine = showPrices(req?.auth) ? ` One DataForSEO Labs ranked_keywords call, about $${unit} (cached ${TTL_DAYS} days; $0 when cached).` : ` One DataForSEO Labs call (cached ${TTL_DAYS} days).`;
  const res = input.run ? await dfs.call(RANKED_ENDPOINT, task, { ttlDays: TTL_DAYS }) : await peek(RANKED_ENDPOINT, task);
  if (!res) return { ...shell, state: 'empty', message: `Press Run to fetch the keywords of ${what} (${locationName(loc)}).${priceLine}`, actions: [{ label: 'Run', href: `/seo/organic-rankings?${new URLSearchParams({ ...pick(query), run: '1' }).toString()}`, method: 'post', estimate: { usd: unit } }], source: { name: 'DataForSEO Labs ranked_keywords (relative_url filter)', fetchedAt: new Date(), cost: 0 }, computed: computedFor(what, loc) };
  const r = res.result?.[0] || null;
  const list = r?.items || [];
  const totalEtv = list.reduce((n, it) => n + (it.ranked_serp_element?.serp_item?.etv || 0), 0);
  const rows = list.map((it) => rankedRow(it, totalEtv)).map((x) => ({ keyword: x.keyword, position: x.position, delta: x.delta, volume: x.volume, kd: x.kd, traffic: x.traffic, cpc: x.cpc, url: x.url }));
  const pages = new Set(rows.map((x) => x.url).filter(Boolean)).size;
  return {
    ...shell,
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : `No ranking keywords found for ${what} in ${locationName(loc)}.`,
    kpis: [
      { label: 'Organic keywords', value: r?.total_count ?? rows.length, sub: `${what} · fetched ${rows.length}` },
      { label: 'Est. traffic', value: Math.round(totalEtv), sub: 'visits / month (fetched set)' },
      { label: 'Ranking pages', value: pages },
      { label: 'Top 10', value: rows.filter((x) => x.position != null && x.position <= 10).length, sub: 'keywords in the fetched set' },
    ],
    tables: [{ title: `Organic positions in ${folder ? 'folder' : 'URL'} (${rows.length})`, columns: COLS, rows, note: `Only keywords whose ranking URL ${folder ? `starts with ${folder}` : `is ${path}`} on ${domain}.` }],
    source: { name: `DataForSEO Labs ranked_keywords (relative_url filter, ${locationName(loc)})`, fetchedAt: res.fetchedAt || new Date(), cost: res.cost || 0, cached: !!res.cached },
    computed: computedFor(what, loc),
  };
}
const pick = (query) => Object.fromEntries(['project', 'domain', 'subfolder', 'scope', 'url', 'location'].filter((k) => query[k] != null && query[k] !== '').map((k) => [k, String(query[k])]));
const computedFor = (what, loc) => `Keywords of ${what}: DataForSEO Labs ranked_keywords for the domain (${locationName(loc)}; Labs is national) filtered server-side on ranked_serp_element.serp_item.relative_url (a folder uses "like /folder/%", a URL "=" its path), top ${SUBFOLDER_LIMIT} by estimated traffic. Opening the page reads the cache only; the call is bought on Run.`;

const base = getTool('seo/organic-rankings');
if (base?.handler) {
  registerTool('seo/organic-rankings', async (ctx) => {
    const query = ctx.req?.query || {};
    if (query.subfolder || (String(query.scope || '') === 'url' && query.url)) return scopedOrganic(ctx);
    return base.handler(ctx);
  }, base.meta);
}
