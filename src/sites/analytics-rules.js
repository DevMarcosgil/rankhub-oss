// Pure rules for site analytics (GHL parity W5.4: traffic channels, browsers, coarse geography, pie charts). No database, no network.
// Nothing here reads or keeps a visitor's address: the only place data comes from is the request's own headers (a browser name from
// the user agent, a country from the edge's country header when the host sends one) and the page's own address (utm tags).

import { esc } from './rules.js';

export const CHANNELS = ['organic', 'social', 'paid', 'email', 'referral', 'direct'];
const SEARCH = /(^|\.)(google|bing|yahoo|duckduckgo|ecosia|baidu|yandex|brave|startpage|ask|aol)\.[a-z.]+$/i;
const SOCIAL = /(^|\.)(facebook|fb|instagram|twitter|x|t\.co|linkedin|lnkd|pinterest|pin|tiktok|youtube|youtu|reddit|threads|snapchat|nextdoor|whatsapp|messenger)\.[a-z.]+$|^(t\.co|lnkd\.in|youtu\.be|fb\.me|pin\.it)$/i;
const MAIL = /(^|\.)(mail\.google|outlook|mail\.yahoo|mail)\./i;

const clean = (v, max) => String(v ?? '').toLowerCase().replace(/[^a-z0-9 _.+-]/g, '').trim().slice(0, max);

// utm tags from a page address's query. Only short, plain words are kept, so a tag cannot carry a name, an email or a link.
export function utmOf(query = {}) {
  return { source: clean(query.utm_source, 60), medium: clean(query.utm_medium, 40), campaign: clean(query.utm_campaign, 60) };
}

// The channel of one visit: a paid or email tag wins, then the referring site, otherwise direct.
export function channelOf({ refHost = '', utm = {} } = {}) {
  const medium = clean(utm.medium, 40); const source = clean(utm.source, 60);
  if (/^(cpc|ppc|paid|paidsearch|paid-search|paidsocial|paid-social|display|cpm|banner|retargeting)$/.test(medium)) return 'paid';
  if (/^(e-?mail|newsletter|sms)$/.test(medium) || /^(email|newsletter)$/.test(source)) return 'email';
  if (medium === 'organic') return 'organic';
  if (medium === 'social' || medium === 'social-media') return 'social';
  const host = String(refHost || '').toLowerCase();
  if (host) {
    if (SEARCH.test(host)) return 'organic';
    if (SOCIAL.test(host)) return 'social';
    if (MAIL.test(host)) return 'email';
    return 'referral';
  }
  if (source && SOCIAL.test(`${source}.com`)) return 'social';
  return 'direct';
}

export function browserOf(ua) {
  const s = String(ua || '');
  if (/Edg(e|A|iOS)?\//.test(s)) return 'Edge';
  if (/OPR\/|Opera/.test(s)) return 'Opera';
  if (/SamsungBrowser/.test(s)) return 'Samsung';
  if (/Firefox\/|FxiOS/.test(s)) return 'Firefox';
  if (/Chrome\/|CriOS/.test(s)) return 'Chrome';
  if (/Safari\//.test(s) && /Version\//.test(s)) return 'Safari';
  return s ? 'Other' : '';
}

const header = (h, name) => { const v = h?.[name]; return Array.isArray(v) ? v[0] : v; };
const place = (v, max) => String(v ?? '').normalize('NFC').replace(/[^\p{L}\p{N} .'-]/gu, '').trim().slice(0, max);
// Coarse place from the headers an edge network adds on its own (Cloudflare: cf-ipcountry, cf-region-code, cf-ipcity). Without those
// headers the place is blank and the reports say so; no address lookup is made and no address is kept.
export function geoFromHeaders(h = {}) {
  const country = String(header(h, 'cf-ipcountry') || header(h, 'x-vercel-ip-country') || header(h, 'x-country-code') || '').toUpperCase();
  const okCountry = /^[A-Z]{2}$/.test(country) && country !== 'XX' && country !== 'T1' ? country : '';
  if (!okCountry) return { country: '', region: '', city: '' };
  let city = header(h, 'cf-ipcity') || header(h, 'x-vercel-ip-city') || '';
  try { city = decodeURIComponent(String(city)); } catch { /* keep as sent */ }
  return { country: okCountry, region: place(header(h, 'cf-region-code') || header(h, 'cf-region') || header(h, 'x-vercel-ip-country-region'), 40), city: place(city, 60) };
}

// ---- reports from rows ----
export function pct(part, whole) { return whole ? Math.round((part / whole) * 1000) / 10 : 0; }
// rows: [{ label, n }] -> adds share, keeps the biggest `max` and folds the rest into "Other".
export function sharesOf(rows, { max = 6 } = {}) {
  const list = rows.filter((r) => Number(r.n) > 0).map((r) => ({ label: String(r.label || '(unknown)'), n: Number(r.n) })).sort((a, b) => b.n - a.n);
  const total = list.reduce((a, r) => a + r.n, 0);
  let top = list.slice(0, max);
  if (list.length > max) top = [...list.slice(0, max - 1), { label: 'Other', n: list.slice(max - 1).reduce((a, r) => a + r.n, 0) }];
  return { total, slices: top.map((r) => ({ ...r, share: pct(r.n, total) })) };
}

// Order revenue figures. cents are whole cents from the orders table; visitors and views from the page log.
export function revenueFigures({ orders = 0, revenueCents = 0, views = 0, visitors = 0 } = {}) {
  const o = Number(orders) || 0; const rev = Number(revenueCents) || 0;
  return {
    orders: o, revenue_cents: rev,
    avg_cart_cents: o ? Math.round(rev / o) : null,
    sales_rate: visitors ? Math.round((o / visitors) * 1000) / 10 : null,
    earnings_per_view_cents: views ? Math.round(rev / views) : null,
  };
}

// Time on page. dwell values are whole seconds, one per visit that was left. A "bounce" is a visit left before `quick` seconds.
export function dwellFigures(values, { quick = 30 } = {}) {
  const v = values.map(Number).filter((x) => Number.isFinite(x) && x >= 0 && x <= 3600);
  if (!v.length) return { visits: 0, avg_seconds: null, quick_exits: 0, quick_exit_rate: null };
  const q = v.filter((x) => x < quick).length;
  return { visits: v.length, avg_seconds: Math.round(v.reduce((a, x) => a + x, 0) / v.length), quick_exits: q, quick_exit_rate: pct(q, v.length) };
}
export const secondsText = (s) => (s == null ? 'n/a' : s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);

// A pie as inline SVG (no script, no outside address). Colours come from the page's own tokens through classes.
export function pieSvg(slices, { size = 160, label: rawLabel = 'Share chart' } = {}) {
  const label = esc(rawLabel);
  const total = slices.reduce((a, s) => a + s.n, 0);
  const r = size / 2 - 2; const c = size / 2;
  if (!total) return `<svg role="img" aria-label="${label}: no data" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><circle cx="${c}" cy="${c}" r="${r}" class="pie-empty"/></svg>`;
  if (slices.length === 1) return `<svg role="img" aria-label="${label}" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><circle cx="${c}" cy="${c}" r="${r}" class="pie-s0"/></svg>`;
  let a0 = -Math.PI / 2; const parts = [];
  slices.forEach((s, i) => {
    const a1 = a0 + (s.n / total) * Math.PI * 2;
    const x0 = c + r * Math.cos(a0); const y0 = c + r * Math.sin(a0); const x1 = c + r * Math.cos(a1); const y1 = c + r * Math.sin(a1);
    parts.push(`<path class="pie-s${i % 8}" d="M${c} ${c} L${x0.toFixed(2)} ${y0.toFixed(2)} A${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)} Z"/>`);
    a0 = a1;
  });
  return `<svg role="img" aria-label="${label}" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${parts.join('')}</svg>`;
}

// Everything a visit tells us beyond the page: utm tags from the page address, a coarse place from edge headers, the browser name. No address.
export const trafficOf = (req, env) => ({ utm: utmOf(env.query), geo: geoFromHeaders(req.headers), browser: browserOf(env.ua) });
