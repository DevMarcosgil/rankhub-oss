// Page analytics for native sites (GHL parity wave 2, lane 11, GHL "Sites > Analytics"). RankHub's own log of its own pages:
// views, clicks, leads, orders, ratings. No raw IP or user agent is stored. The visitor id is an HMAC of IP + user agent +
// the day, so it counts people within a day and cannot be reversed or followed from one day to the next.
import crypto from 'node:crypto';
import { q } from '../db.js';
import { config } from '../config.js';
import { channelOf, sharesOf, revenueFigures, dwellFigures, CHANNELS } from './analytics-rules.js';

export const EVENT_KINDS = ['view', 'click', 'lead', 'order', 'rating', 'qr', 'popup', 'video', 'dwell'];
export const WIN_KINDS = ['lead', 'order', 'click'];
const secret = () => config.sessionSecret || 'dev-only-secret';

export function visitorHash(ip, ua, day = new Date().toISOString().slice(0, 10)) {
  return crypto.createHmac('sha256', secret()).update(`v|${ip}|${ua}|${day}`).digest('hex').slice(0, 32);
}
export const deviceOf = (ua) => (/Mobi|Android|iPhone|iPad|iPod/i.test(String(ua || '')) ? 'mobile' : 'desktop');
export const isBot = (ua) => !ua || /bot|crawl|spider|slurp|preview|facebookexternalhit|headless|curl|wget|python-requests|monitor|uptime/i.test(String(ua));
export function refHostOf(referer, ownHosts = []) {
  try {
    const h = new URL(String(referer)).hostname.toLowerCase().replace(/^www\./, '');
    return ownHosts.map((x) => String(x).toLowerCase().replace(/^www\./, '')).includes(h) ? '' : h.slice(0, 120);
  } catch { return ''; }
}

// extra (W5.4, all optional): utmSource, utmCampaign, country, region, city, browser, refId (a QR element or author), postId (a blog post).
// The channel is worked out here from the referring site and the utm tags; no address is stored.
export async function recordEvent(site, { pageId = null, variant = 'A', kind, visitor = '', refHost = '', device = 'desktop', value = null, utm = null, geo = null, browser = '', refId = '', postId = null }) {
  if (!EVENT_KINDS.includes(kind)) return false;
  const v = /^[A-D]$/.test(variant) ? variant : 'A';
  const channel = kind === 'view' ? channelOf({ refHost, utm: utm || {} }) : '';
  await q('INSERT INTO site_events (workspace_id, project_id, site_id, page_id, variant, kind, visitor_hash, ref_host, device, value, channel, utm_source, utm_campaign, country, region, city, browser, ref_id, post_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [site.workspace_id, site.project_id, site.id, pageId, v, kind, String(visitor).slice(0, 32), String(refHost).slice(0, 120), device === 'mobile' ? 'mobile' : 'desktop', Number.isFinite(value) ? Math.max(-100000, Math.min(100000, Math.trunc(value))) : null,
      channel, String(utm?.source || '').slice(0, 60), String(utm?.campaign || '').slice(0, 60), String(geo?.country || '').slice(0, 2), String(geo?.region || '').slice(0, 40), String(geo?.city || '').slice(0, 60), String(browser || '').slice(0, 10), String(refId || '').slice(0, 12), Number(postId) > 0 ? Number(postId) : null]);
  return true;
}

export const RANGES = { '7': 7, '30': 30, '90': 90, '365': 365 };
export function rangeDays(v) { return RANGES[String(v)] || 30; }

// One WHERE for every report. Always scoped to the signed-in workspace and project. Filters (all optional): siteId, assetKind
// (funnel, website, blog, store, webinar), channel, device, country, pageId. alias e = site_events.
export const ASSET_KINDS = ['funnel', 'website', 'blog', 'store', 'webinar'];
export function filt(scope, { siteId = null, days = 30, assetKind = '', channel = '', device = '', country = '', pageId = null } = {}) {
  const args = [scope.workspaceId, scope.projectId, days];
  let where = 'e.workspace_id=? AND e.project_id=? AND e.created_at >= (NOW() - INTERVAL ? DAY)';
  if (siteId) { where += ' AND e.site_id=?'; args.push(Number(siteId)); }
  if (ASSET_KINDS.includes(assetKind)) { where += ' AND e.site_id IN (SELECT id FROM site_sites WHERE workspace_id=? AND project_id=? AND kind=?)'; args.push(scope.workspaceId, scope.projectId, assetKind); }
  if (channel === 'direct') where += " AND (e.channel='direct' OR (e.channel='' AND e.ref_host=''))";
  else if (channel === 'referral') where += " AND (e.channel='referral' OR (e.channel='' AND e.ref_host<>''))";
  else if (CHANNELS.includes(channel)) { where += ' AND e.channel=?'; args.push(channel); }
  if (device === 'mobile' || device === 'desktop') { where += ' AND e.device=?'; args.push(device); }
  if (/^[A-Za-z]{2}$/.test(String(country))) { where += ' AND e.country=?'; args.push(String(country).toUpperCase()); }
  if (pageId) { where += ' AND e.page_id=?'; args.push(Number(pageId)); }
  return { where, args };
}

// Per page: views, distinct visitors, clicks, leads, orders, and the conversion rate (leads + orders per visitor).
export async function pageStats(scope, opts = {}) {
  const { where, args } = filt(scope, opts);
  const rows = await q(`SELECT e.site_id, e.page_id, p.title AS page_title, p.slug AS page_slug, s.name AS site_name,
      SUM(e.kind='view') AS views, COUNT(DISTINCT CASE WHEN e.kind='view' THEN e.visitor_hash END) AS visitors,
      SUM(e.kind='click') AS clicks, SUM(e.kind='lead') AS leads, SUM(e.kind='order') AS orders, SUM(e.kind='rating') AS ratings, AVG(CASE WHEN e.kind='rating' THEN e.value END) AS rating_avg,
      AVG(CASE WHEN e.kind='dwell' THEN e.value END) AS dwell_avg
    FROM site_events e LEFT JOIN site_pages p ON p.id=e.page_id AND p.workspace_id=e.workspace_id LEFT JOIN site_sites s ON s.id=e.site_id AND s.workspace_id=e.workspace_id
    WHERE ${where} AND e.post_id IS NULL GROUP BY e.site_id, e.page_id, p.title, p.slug, s.name ORDER BY views DESC LIMIT 500`, args);
  return rows.map((r) => {
    const visitors = Number(r.visitors) || 0; const wins = (Number(r.leads) || 0) + (Number(r.orders) || 0);
    return { site_id: Number(r.site_id), page_id: r.page_id == null ? null : Number(r.page_id), page_title: r.page_title || '(deleted page)', page_slug: r.page_slug || '', site_name: r.site_name || '', views: Number(r.views) || 0, visitors, clicks: Number(r.clicks) || 0, leads: Number(r.leads) || 0, orders: Number(r.orders) || 0, ratings: Number(r.ratings) || 0, rating_avg: r.rating_avg == null ? null : Math.round(Number(r.rating_avg) * 10) / 10, avg_seconds: r.dwell_avg == null ? null : Math.round(Number(r.dwell_avg)), conversion_rate: visitors ? Math.round((wins / visitors) * 1000) / 10 : null };
  });
}
export async function dailySeries(scope, opts = {}) {
  const { where, args } = filt(scope, opts);
  const rows = await q(`SELECT DATE(e.created_at) AS d, SUM(e.kind='view') AS views, SUM(e.kind IN ('lead','order')) AS conversions FROM site_events e WHERE ${where} GROUP BY DATE(e.created_at) ORDER BY d`, args);
  return rows.map((r) => ({ day: new Date(r.d).toISOString().slice(0, 10), views: Number(r.views) || 0, conversions: Number(r.conversions) || 0 }));
}
export async function topReferrers(scope, opts = {}) {
  const { where, args } = filt(scope, opts);
  const rows = await q(`SELECT CASE WHEN e.ref_host='' THEN '(direct)' ELSE e.ref_host END AS source, COUNT(*) AS views, COUNT(DISTINCT e.visitor_hash) AS visitors FROM site_events e WHERE ${where} AND e.kind='view' GROUP BY source ORDER BY views DESC LIMIT 15`, args);
  return rows.map((r) => ({ source: r.source, views: Number(r.views), visitors: Number(r.visitors) }));
}
export async function deviceSplit(scope, opts = {}) {
  const { where, args } = filt(scope, opts);
  const rows = await q(`SELECT e.device, COUNT(*) AS views FROM site_events e WHERE ${where} AND e.kind='view' GROUP BY e.device`, args);
  return Object.fromEntries(rows.map((r) => [r.device, Number(r.views)]));
}
// D-A4-029: visits grouped into organic, social, paid, email, referral and direct. Older rows have no channel; they fall back to the referrer.
export async function channelSplit(scope, opts = {}) {
  const { where, args } = filt(scope, opts);
  const rows = await q(`SELECT CASE WHEN e.channel<>'' THEN e.channel WHEN e.ref_host<>'' THEN 'referral' ELSE 'direct' END AS label, COUNT(*) AS n, COUNT(DISTINCT e.visitor_hash) AS visitors
    FROM site_events e WHERE ${where} AND e.kind='view' GROUP BY label ORDER BY n DESC`, args);
  return rows.map((r) => ({ label: r.label, n: Number(r.n), visitors: Number(r.visitors) }));
}
export async function campaignSplit(scope, opts = {}) {
  const { where, args } = filt(scope, opts);
  const rows = await q(`SELECT e.utm_source AS source, e.utm_campaign AS campaign, COUNT(*) AS views FROM site_events e WHERE ${where} AND e.kind='view' AND (e.utm_source<>'' OR e.utm_campaign<>'') GROUP BY e.utm_source, e.utm_campaign ORDER BY views DESC LIMIT 15`, args);
  return rows.map((r) => ({ source: r.source, campaign: r.campaign, views: Number(r.views) }));
}
// D-A4-030: country, state and city of visits, only where the host's edge sent them. Never an address.
export async function geoSplit(scope, opts = {}) {
  const { where, args } = filt(scope, opts);
  const base = `FROM site_events e WHERE ${where} AND e.kind='view'`;
  const [countries, regions, cities, known] = await Promise.all([
    q(`SELECT e.country AS label, COUNT(*) AS n ${base} AND e.country<>'' GROUP BY e.country ORDER BY n DESC LIMIT 20`, args),
    q(`SELECT e.country, e.region AS label, COUNT(*) AS n ${base} AND e.region<>'' GROUP BY e.country, e.region ORDER BY n DESC LIMIT 20`, args),
    q(`SELECT e.country, e.region, e.city AS label, COUNT(*) AS n ${base} AND e.city<>'' GROUP BY e.country, e.region, e.city ORDER BY n DESC LIMIT 20`, args),
    q(`SELECT SUM(e.country<>'') AS known, COUNT(*) AS total ${base}`, args),
  ]);
  const num = (r) => ({ ...r, n: Number(r.n) });
  return { countries: countries.map(num), regions: regions.map(num), cities: cities.map(num), known: Number(known[0]?.known) || 0, total: Number(known[0]?.total) || 0 };
}
// GHL parity lane D D-A5-056 (CRM_SITE_GEO_DRILL): every state of one country with its views and visitors, the state map, and the
// cities of one picked state. Same rule as geoSplit: only the place the host's edge network sent, never an address.
export async function geoDrill(scope, opts = {}, { country = 'US', region = '' } = {}) {
  const c = /^[A-Za-z]{2}$/.test(String(country || '')) ? String(country).toUpperCase() : 'US';
  const reg = String(region || '').trim().slice(0, 40);
  const { where, args } = filt(scope, { ...opts, country: '' });
  const base = `FROM site_events e WHERE ${where} AND e.kind='view' AND e.country=?`;
  const num = (r) => ({ label: r.label, n: Number(r.n), visitors: Number(r.visitors) });
  const regions = (await q(`SELECT e.region AS label, COUNT(*) AS n, COUNT(DISTINCT e.visitor_hash) AS visitors ${base} AND e.region<>'' GROUP BY e.region ORDER BY n DESC, e.region LIMIT 100`, [...args, c])).map(num);
  let cities = []; let noCity = 0;
  if (reg) {
    cities = (await q(`SELECT e.city AS label, COUNT(*) AS n, COUNT(DISTINCT e.visitor_hash) AS visitors ${base} AND e.region=? AND e.city<>'' GROUP BY e.city ORDER BY n DESC, e.city LIMIT 100`, [...args, c, reg])).map(num);
    noCity = Number((await q(`SELECT COUNT(*) AS n ${base} AND e.region=? AND e.city=''`, [...args, c, reg]))[0]?.n) || 0;
  }
  const { stateTiles } = await import('../crm/dash-extras-rules.js');
  return { country: c, region: reg, regions, cities, noCity, tiles: c === 'US' ? stateTiles(regions) : [] };
}
export async function browserSplit(scope, opts = {}) {
  const { where, args } = filt(scope, opts);
  const rows = await q(`SELECT CASE WHEN e.browser='' THEN 'Unknown' ELSE e.browser END AS label, COUNT(*) AS n FROM site_events e WHERE ${where} AND e.kind='view' GROUP BY label ORDER BY n DESC`, args);
  return rows.map((r) => ({ label: r.label, n: Number(r.n) }));
}
// D-A4-030: average time on a page and the share of visits left in under 30 seconds. One "dwell" event per visit that was left.
export async function dwellStats(scope, opts = {}) {
  const { where, args } = filt(scope, opts);
  const rows = await q(`SELECT e.value FROM site_events e WHERE ${where} AND e.kind='dwell' AND e.value IS NOT NULL ORDER BY e.id DESC LIMIT 20000`, args);
  return dwellFigures(rows.map((r) => r.value));
}
// GHL-651: order revenue for the same range, read from the store's own orders (cancelled orders do not count).
export async function revenueStats(scope, opts = {}, totals = { views: 0, visitors: 0 }) {
  const args = [scope.workspaceId, scope.projectId, opts.days || 30];
  let where = "o.workspace_id=? AND o.project_id=? AND o.status<>'cancelled' AND o.created_at >= (NOW() - INTERVAL ? DAY)";
  if (opts.siteId) { where += ' AND o.site_id=?'; args.push(Number(opts.siteId)); }
  if (ASSET_KINDS.includes(opts.assetKind)) { where += ' AND o.site_id IN (SELECT id FROM site_sites WHERE workspace_id=? AND project_id=? AND kind=?)'; args.push(scope.workspaceId, scope.projectId, opts.assetKind); }
  const r = (await q(`SELECT COUNT(*) AS orders, COALESCE(SUM(o.total_cents),0) AS revenue FROM site_orders o WHERE ${where}`, args))[0] || {};
  return revenueFigures({ orders: Number(r.orders) || 0, revenueCents: Number(r.revenue) || 0, views: totals.views, visitors: totals.visitors });
}
// D-A4-031: step by step comparison inside one funnel: visitors per step, and how many of the step before reached it.
export async function funnelSteps(scope, opts = {}) {
  if (!opts.siteId) return [];
  const rows = await q(`SELECT p.id, p.title, p.position, COUNT(DISTINCT CASE WHEN e.kind='view' THEN e.visitor_hash END) AS visitors, COALESCE(SUM(e.kind='view'),0) AS views, COALESCE(SUM(e.kind IN ('lead','order')),0) AS wins
    FROM site_pages p LEFT JOIN site_events e ON e.page_id=p.id AND e.workspace_id=p.workspace_id AND e.project_id=p.project_id AND e.created_at >= (NOW() - INTERVAL ? DAY)
    WHERE p.workspace_id=? AND p.project_id=? AND p.site_id=? GROUP BY p.id, p.title, p.position ORDER BY p.position, p.id`, [opts.days || 30, scope.workspaceId, scope.projectId, Number(opts.siteId)]);
  let prev = null;
  return rows.map((r) => {
    const visitors = Number(r.visitors) || 0;
    const out = { page_id: Number(r.id), title: r.title, views: Number(r.views) || 0, visitors, wins: Number(r.wins) || 0, from_previous: prev == null ? null : (prev ? Math.round((visitors / prev) * 1000) / 10 : 0) };
    prev = visitors;
    return out;
  });
}
export async function siteAnalytics(scope, input = {}) {
  const days = rangeDays(input.range);
  const opts = { siteId: input.site_id || null, days, assetKind: input.asset || '', channel: input.channel || '', device: input.device || '', country: input.country || '', pageId: input.page_id || null };
  const [pages, series, referrers, devices, channels, campaigns, geo, browsers, dwell, steps] = await Promise.all([pageStats(scope, opts), dailySeries(scope, opts), topReferrers(scope, opts), deviceSplit(scope, opts), channelSplit(scope, opts), campaignSplit(scope, opts), geoSplit(scope, opts), browserSplit(scope, opts), dwellStats(scope, opts), funnelSteps(scope, opts)]);
  const totals = pages.reduce((a, p) => ({ views: a.views + p.views, visitors: a.visitors + p.visitors, leads: a.leads + p.leads, orders: a.orders + p.orders, clicks: a.clicks + p.clicks }), { views: 0, visitors: 0, leads: 0, orders: 0, clicks: 0 });
  const revenue = await revenueStats(scope, opts, totals);
  return {
    days, totals, pages, series, referrers, devices, channels, campaigns, geo, browsers, dwell, revenue, steps,
    filters: { asset: ASSET_KINDS.includes(opts.assetKind) ? opts.assetKind : '', channel: CHANNELS.includes(opts.channel) ? opts.channel : '', device: ['mobile', 'desktop'].includes(opts.device) ? opts.device : '', country: /^[A-Za-z]{2}$/.test(String(opts.country)) ? String(opts.country).toUpperCase() : '' },
    shares: { channels: sharesOf(channels), browsers: sharesOf(browsers), devices: sharesOf(Object.entries(devices).map(([label, n]) => ({ label, n }))), countries: sharesOf(geo.countries) },
  };
}

// D-A4-058: blog analytics. A post view is an event with the post's id; devices, trends, categories and author-page visits come from the same log.
export async function blogAnalytics(scope, input = {}) {
  const days = rangeDays(input.range);
  const siteId = Number(input.site_id) > 0 ? Number(input.site_id) : null;
  const { where, args } = filt(scope, { siteId, days, assetKind: siteId ? '' : 'blog' });
  const posts = await q(`SELECT e.post_id, p.title, p.slug, p.deleted_at, SUM(e.kind='view') AS views, COUNT(DISTINCT CASE WHEN e.kind='view' THEN e.visitor_hash END) AS visitors, AVG(CASE WHEN e.kind='dwell' THEN e.value END) AS dwell_avg
    FROM site_events e LEFT JOIN site_blog_posts p ON p.id=e.post_id AND p.workspace_id=e.workspace_id WHERE ${where} AND e.post_id IS NOT NULL GROUP BY e.post_id, p.title, p.slug, p.deleted_at ORDER BY views DESC LIMIT 25`, args);
  const series = await q(`SELECT DATE(e.created_at) AS d, SUM(e.kind='view') AS views FROM site_events e WHERE ${where} AND e.post_id IS NOT NULL GROUP BY DATE(e.created_at) ORDER BY d`, args);
  const devices = await q(`SELECT e.device AS label, COUNT(*) AS n FROM site_events e WHERE ${where} AND e.post_id IS NOT NULL AND e.kind='view' GROUP BY e.device`, args);
  const cats = await q(`SELECT COALESCE(c.name,'(no category)') AS label, COUNT(*) AS n FROM site_events e JOIN site_blog_posts p ON p.id=e.post_id AND p.workspace_id=e.workspace_id LEFT JOIN site_blog_categories c ON c.id=p.category_id AND c.workspace_id=p.workspace_id WHERE ${where} AND e.kind='view' GROUP BY label ORDER BY n DESC LIMIT 12`, args);
  const authors = await q(`SELECT a.name AS label, COUNT(*) AS n FROM site_events e JOIN site_blog_authors a ON CONCAT('a', a.id)=e.ref_id AND a.workspace_id=e.workspace_id AND a.project_id=e.project_id WHERE ${where} AND e.kind='view' AND e.post_id IS NULL AND e.ref_id LIKE 'a%' GROUP BY a.name ORDER BY n DESC LIMIT 12`, args);
  const channels = await q(`SELECT CASE WHEN e.channel<>'' THEN e.channel WHEN e.ref_host<>'' THEN 'referral' ELSE 'direct' END AS label, COUNT(*) AS n FROM site_events e WHERE ${where} AND e.post_id IS NOT NULL AND e.kind='view' GROUP BY label ORDER BY n DESC`, args);
  const n = (r) => ({ label: r.label, n: Number(r.n) });
  return {
    days, totals: { views: posts.reduce((a, p) => a + Number(p.views || 0), 0), visitors: posts.reduce((a, p) => a + Number(p.visitors || 0), 0), posts: posts.length },
    top_posts: posts.map((p) => ({ post_id: Number(p.post_id), title: p.title || '(deleted post)', slug: p.slug || '', deleted: !!p.deleted_at, views: Number(p.views) || 0, visitors: Number(p.visitors) || 0, avg_seconds: p.dwell_avg == null ? null : Math.round(Number(p.dwell_avg)) })),
    series: series.map((r) => ({ day: new Date(r.d).toISOString().slice(0, 10), views: Number(r.views) || 0 })),
    devices: devices.map(n), categories: cats.map(n), author_clicks: authors.map(n), channels: channels.map(n),
  };
}

// GHL-724: scans of QR elements on pages, from the page log (total, unique people, last scan), per element.
export async function qrElementScans(scope, { pageId = null, days = 90 } = {}) {
  const rows = await q("SELECT e.page_id, e.ref_id, COUNT(*) AS scans, COUNT(DISTINCT e.visitor_hash) AS unique_scans, MAX(e.created_at) AS last_scan FROM site_events e WHERE e.workspace_id=? AND e.project_id=? AND e.kind='qr' AND e.created_at >= (NOW() - INTERVAL ? DAY) AND (? IS NULL OR e.page_id=?) GROUP BY e.page_id, e.ref_id ORDER BY scans DESC LIMIT 200", [scope.workspaceId, scope.projectId, days, pageId, pageId]);
  return rows.map((r) => ({ page_id: r.page_id == null ? null : Number(r.page_id), element: r.ref_id, scans: Number(r.scans), unique_scans: Number(r.unique_scans), last_scan: r.last_scan }));
}
