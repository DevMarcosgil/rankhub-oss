// HTML -> links, mentions and page signals for the backlink verifier. Pure (cheerio only), no I/O.
import * as cheerio from 'cheerio';

export const normHost = (h) => String(h || '').toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
export function hostOf(u) { try { return normHost(new URL(u).hostname); } catch { return ''; } }

// True when host is the target or a subdomain of it.
export function hostMatches(host, target) {
  const h = normHost(host); const t = normHost(target);
  return !!h && !!t && (h === t || h.endsWith(`.${t}`));
}

// parsePage(html, baseUrl) -> { title, text, links: [{ href, host, anchor, rel: [] }], externalLinks }
export function parsePage(html, baseUrl) {
  const $ = cheerio.load(String(html || ''));
  const title = $('title').first().text().replace(/\s+/g, ' ').trim().slice(0, 300);
  const baseHref = $('base[href]').attr('href');
  let base = baseUrl;
  try { if (baseHref) base = new URL(baseHref, baseUrl).toString(); } catch { /* keep baseUrl */ }
  const links = [];
  $('a[href]').each((_, el) => {
    const raw = String($(el).attr('href') || '').trim();
    if (!raw || /^(?:javascript:|mailto:|tel:|#)/i.test(raw)) return;
    let abs;
    try { abs = new URL(raw, base); } catch { return; }
    if (!/^https?:$/.test(abs.protocol)) return;
    const img = $(el).find('img[alt]').first().attr('alt');
    const txt = $(el).text().replace(/\s+/g, ' ').trim();
    const rel = String($(el).attr('rel') || '').toLowerCase().split(/\s+/).filter(Boolean);
    links.push({ href: abs.toString(), host: normHost(abs.hostname), anchor: (txt || (img ? `[img] ${img}` : '')).slice(0, 250), rel });
  });
  $('script, style, noscript, template').remove();
  const text = $('body').text().replace(/\s+/g, ' ').trim();
  const pageHost = hostOf(baseUrl);
  const externalLinks = links.filter((l) => l.host && l.host !== pageHost && !l.host.endsWith(`.${pageHost}`)).length;
  return { title, text, links, externalLinks };
}

export function targetLinks(links, target) {
  return links.filter((l) => hostMatches(l.host, target));
}

// The rel that matters for a set of links to the target: the best one wins (a followed link beats nofollow).
export function relSummary(found) {
  if (!found.length) return null;
  const flags = (l) => ['nofollow', 'ugc', 'sponsored'].filter((r) => l.rel.includes(r));
  const followed = found.find((l) => !flags(l).length);
  if (followed) return 'follow';
  return [...new Set(found.flatMap(flags))].sort().join(',');
}

const digits = (s) => String(s || '').replace(/\D/g, '');

// Phone digits appear in text with any separators: (859) 555-0100, 859.555.0100, 8595550100.
export function phoneInText(text, phone) {
  const d = digits(phone).replace(/^1(?=\d{10}$)/, '');
  if (d.length !== 10) return false;
  const re = new RegExp(`(?<!\\d)1?[\\s.(-]*${d.slice(0, 3)}[\\s.)-]*${d.slice(3, 6)}[\\s.-]*${d.slice(6)}(?!\\d)`);
  return re.test(String(text || ''));
}

// findMention(text, { domain, brands: [], phones: [] }) -> { kind, value } | null
// localWords: when given, a BRAND match also needs one of them on the page. A generic name like "Central
// Property Services" otherwise matches companies in the UK, NZ and Minnesota (measured 10/02).
export function findMention(text, { domain, brands = [], phones = [], localWords = null } = {}) {
  const t = String(text || '');
  const low = t.toLowerCase();
  if (domain && low.includes(normHost(domain))) return { kind: 'domain', value: normHost(domain) };
  const esc = (w) => String(w).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const local = !localWords || !localWords.length || localWords.some((w) => new RegExp(`\\b${esc(w)}\\b`).test(low));
  for (const b of brands) {
    const bb = String(b || '').trim();
    if (bb.length >= 5 && local && low.includes(bb.toLowerCase())) return { kind: 'brand', value: bb };
  }
  for (const p of phones) if (phoneInText(t, p)) return { kind: 'phone', value: p };
  return null;
}

// Pages we do not get past. Never bypassed: recorded as blocked with the reason.
export function blockedReason(status, html, title = '') {
  if (status === 401 || status === 403) return `HTTP ${status} (login or access denied)`;
  if (status === 407) return 'proxy authentication required';
  const h = String(html || '').slice(0, 60000);
  const t = String(title || '');
  if (/<title>\s*(?:just a moment|attention required|access denied|verifying you are human)/i.test(h) || /cf-challenge|cf_chl_|challenges\.cloudflare\.com|g-recaptcha|h-captcha|hcaptcha\.com\/1\/api|captcha-delivery\.com|px-captcha/i.test(h)) return 'CAPTCHA / bot challenge';
  if (/class=["'][^"']*\bpaywall\b|id=["']paywall|subscribe to (?:continue|keep) reading|this content is for (?:subscribers|members) only/i.test(h)) return 'paywall';
  if (/type=["']password["']/i.test(h) && /(?:log ?in|sign ?in)/i.test(t || h.slice(0, 4000))) return 'login wall';
  return null;
}

// Thin = too little text to hold the links a reader sees (likely JS-rendered).
export function isThin({ text, links }, html = '') {
  const textLen = String(text || '').length;
  const scripts = (String(html).match(/<script\b/gi) || []).length;
  if (textLen < 400 && links.length < 15) return true;
  if (/<div id=["'](?:root|app|__next)["']>\s*<\/div>/i.test(html) && textLen < 1500) return true;
  return scripts > 25 && textLen < 1200;
}

// JS-light variants: server-rendered alternates many CMSs expose. Same host only.
export function lightVariants(url) {
  let u;
  try { u = new URL(url); } catch { return []; }
  const out = [];
  const path = u.pathname.replace(/\/$/, '');
  const add = (x) => { if (x && x !== url && !out.includes(x)) out.push(x); };
  add(`${u.origin}${path}/amp/${u.search}`);
  const withParam = (k, v) => { const c = new URL(u.toString()); c.searchParams.set(k, v); return c.toString(); };
  add(withParam('amp', '1'));
  add(withParam('output', 'amp'));
  add(withParam('print', '1'));
  return out;
}
