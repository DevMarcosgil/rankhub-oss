// Site Audit page extras (migration 249, crawl_pages.extra JSON). Everything the extra rules in
// rules-extra.js need that the 25 base columns do not carry. Pure: takes a cheerio document, the page URL
// and the response headers, returns one small JSON object. Nothing here fetches anything.
//
// Size discipline: this object is stored once per crawled page, so every list is capped.
import crypto from 'node:crypto';

const LEGACY_IMG = /\.(jpe?g|png|gif|bmp|tiff?)(\?|#|$)/i;
const MODERN_IMG = /\.(webp|avif|svg)(\?|#|$)/i;
const GENERIC_ANCHOR = /^(click here|here|read more|more|learn more|link|this|this link|click|details|more info|continue|view|see more|go)$/i;
const FILENAME_ALT = /^[\w\- ]+\.(jpe?g|png|gif|webp|avif|svg|bmp)$/i;
const IMG_CAP = 40;
const SCHEMA_CAP = 30;

// 32-bit FNV-1a with a seed, so one pass over the words gives the two halves of a 64-bit simhash.
function fnv(str, seed) {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// 64-bit simhash of 3-word shingles, as 16 hex chars. Two near-identical bodies differ in few bits.
export function simhash(text) {
  const words = String(text || '').toLowerCase().match(/[a-z0-9À-ɏ']+/g) || [];
  if (words.length < 3) return null;
  const acc = new Int32Array(64);
  for (let i = 0; i + 3 <= words.length; i++) {
    const sh = `${words[i]} ${words[i + 1]} ${words[i + 2]}`;
    const hi = fnv(sh, 0x9e3779b1);
    const lo = fnv(sh, 0x85ebca6b);
    for (let b = 0; b < 32; b++) {
      acc[b] += (lo >>> b) & 1 ? 1 : -1;
      acc[32 + b] += (hi >>> b) & 1 ? 1 : -1;
    }
  }
  let hi = 0; let lo = 0;
  for (let b = 0; b < 32; b++) {
    if (acc[b] > 0) lo |= 1 << b;
    if (acc[32 + b] > 0) hi |= 1 << b;
  }
  return (hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0');
}

export function hamming(a, b) {
  if (!a || !b || a.length !== 16 || b.length !== 16) return 64;
  let d = 0;
  for (let i = 0; i < 16; i += 8) {
    let x = (parseInt(a.slice(i, i + 8), 16) ^ parseInt(b.slice(i, i + 8), 16)) >>> 0;
    while (x) { d += x & 1; x >>>= 1; }
  }
  return d;
}

function norm(u, base) {
  try { const x = new URL(u, base); if (!/^https?:$/.test(x.protocol)) return null; x.hash = ''; return x.href; } catch { return null; }
}

// Top-level JSON-LD nodes with the keys they actually fill in. Walks arrays, @graph and nested objects.
export function schemaNodes($) {
  const nodes = [];
  let withoutContext = 0;
  const walk = (node, inheritedContext) => {
    if (Array.isArray(node)) { node.forEach((n) => walk(n, inheritedContext)); return; }
    if (!node || typeof node !== 'object') return;
    const ctx = node['@context'] || inheritedContext;
    const t = node['@type'];
    const types = typeof t === 'string' ? [t] : Array.isArray(t) ? t.filter((x) => typeof x === 'string') : [];
    if (types.length && nodes.length < SCHEMA_CAP) {
      const keys = Object.entries(node).filter(([k, v]) => !k.startsWith('@') && v != null && v !== '' && !(Array.isArray(v) && !v.length)).map(([k]) => k);
      nodes.push({ t: types.map((x) => String(x).replace(/^https?:\/\/schema\.org\//i, '')), keys });
    }
    for (const [k, v] of Object.entries(node)) if (k !== '@context' && v && typeof v === 'object') walk(v, ctx);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    let data;
    try { data = JSON.parse($(el).contents().text()); } catch { return; }
    const top = Array.isArray(data) ? data : [data];
    for (const d of top) if (d && typeof d === 'object' && !d['@context']) withoutContext++;
    walk(data, null);
  });
  return { nodes, withoutContext };
}

// Main content text: <main>/<article> when present, else the body without navigation chrome.
export function contentText($) {
  let root = $('main, article, [role="main"]').first();
  if (!root.length) root = $('body');
  const c = root.clone();
  c.find('script, style, noscript, template, svg, nav, header, footer, aside, form').remove();
  return c.text().replace(/\s+/g, ' ').trim();
}

function headingSkips($) {
  let prev = 0; let skips = 0;
  $('h1, h2, h3, h4, h5, h6').each((_, el) => {
    const lvl = Number(el.tagName.slice(1));
    if (prev && lvl > prev + 1) skips++;
    prev = lvl;
  });
  return skips;
}

function parseLinkHeaderCanonical(link) {
  if (!link) return null;
  const m = /<([^>]+)>\s*;\s*rel="?canonical"?/i.exec(String(link));
  return m ? m[1] : null;
}

export function extractExtras($, url, { headers = {}, bodyBytes = 0, htmlLength = 0, rawHtml = '' } = {}) {
  const isHttps = url.startsWith('https://');
  const robotsAll = `${$('meta[name="robots"]').attr('content') || ''} ${$('meta[name="googlebot"]').attr('content') || ''}`.toLowerCase();
  const xr = String(headers.xRobots || '').toLowerCase();

  // Images (first IMG_CAP): dimensions, format, lazy loading, alt hygiene. Distinct absolute sources for the size probe.
  const imgs = $('img');
  let imgNoDims = 0; let imgLegacy = 0; let imgNotLazy = 0; let imgLongAlt = 0; let imgAltFile = 0;
  const imgSrcs = [];
  imgs.each((i, el) => {
    if (i >= IMG_CAP) return;
    const $el = $(el);
    const src = String($el.attr('src') || $el.attr('data-src') || '').trim();
    if (!src || src.startsWith('data:')) return;
    const hasDims = !!($el.attr('width') && $el.attr('height')) || /aspect-ratio|width\s*:|height\s*:/i.test(String($el.attr('style') || ''));
    if (!hasDims) imgNoDims++;
    if (LEGACY_IMG.test(src) && !MODERN_IMG.test(src) && !$el.closest('picture').find('source[type*="webp"], source[type*="avif"]').length) imgLegacy++;
    const lazy = String($el.attr('loading') || '').toLowerCase() === 'lazy' || !!$el.attr('data-src') || !!$el.attr('data-lazy-src');
    if (i >= 3 && !lazy) imgNotLazy++; // the first few can load eagerly
    const alt = String($el.attr('alt') || '').trim();
    if (alt.length > 125) imgLongAlt++;
    if (alt && FILENAME_ALT.test(alt)) imgAltFile++;
    const abs = norm(src, url);
    if (abs && !imgSrcs.includes(abs) && imgSrcs.length < 20) imgSrcs.push(abs);
  });

  // Links: anchors with nothing to read, throwaway wording, target=_blank without noopener.
  let emptyAnchors = 0; let genericAnchors = 0; let blankNoRel = 0; let internalOut = 0; let externalOut = 0;
  const host = (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  $('a[href]').each((_, el) => {
    const $el = $(el);
    const href = String($el.attr('href') || '').trim();
    if (!href || /^(mailto:|tel:|javascript:|#)/i.test(href)) return;
    const abs = norm(href, url);
    if (!abs) return;
    const h = new URL(abs).hostname.replace(/^www\./, '');
    const internal = h === host;
    if (internal) internalOut++; else externalOut++;
    const text = $el.text().replace(/\s+/g, ' ').trim();
    const hasImgAlt = !!String($el.find('img').attr('alt') || '').trim();
    const aria = String($el.attr('aria-label') || $el.attr('title') || '').trim();
    if (!text && !hasImgAlt && !aria) emptyAnchors++;
    else if (text && GENERIC_ANCHOR.test(text)) genericAnchors++;
    const rel = String($el.attr('rel') || '').toLowerCase();
    if (String($el.attr('target') || '').toLowerCase() === '_blank' && !internal && !/noopener|noreferrer/.test(rel)) blankNoRel++;
  });

  const head = $('head');
  const renderBlocking = head.find('script[src]').filter((_, el) => !$(el).attr('async') && !$(el).attr('defer') && String($(el).attr('type') || '').toLowerCase() !== 'module').length;
  const cssCount = $('link[rel~="stylesheet"][href]').length;
  const scriptCount = $('script[src]').length;
  const insecureForms = isHttps ? $('form[action^="http://"]').length : 0;
  const metaRefresh = $('meta[http-equiv="refresh"]').filter((_, el) => /url\s*=/i.test(String($(el).attr('content') || ''))).length > 0;
  const viewportRaw = String($('meta[name="viewport"]').attr('content') || '').toLowerCase();
  const viewportBad = /user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*1(\.0)?(\s|,|$)/.test(viewportRaw);

  const text = contentText($);
  const allText = $('body').text().replace(/\s+/g, ' ').trim();
  const sh = text.split(' ').length >= 100 ? simhash(text) : null;
  const sc = schemaNodes($);

  return {
    v: 1,
    titleCount: $('title').length,
    descCount: $('meta[name="description"]').length,
    canonicalCount: $('link[rel="canonical"]').length,
    canonicalHeader: parseLinkHeaderCanonical(headers.link) ? norm(parseLinkHeaderCanonical(headers.link), url) : null,
    xRobots: xr || null,
    metaNofollow: /\bnofollow\b/.test(robotsAll),
    snippetBlocked: /\bnosnippet\b|max-snippet\s*:\s*0\b/.test(robotsAll),
    noindexHeader: /\bnoindex\b/.test(xr),
    h1Texts: $('h1').map((_, el) => $(el).text().replace(/\s+/g, ' ').trim().slice(0, 200)).get().slice(0, 3),
    headingSkips: headingSkips($),
    imgNoDims, imgLegacy, imgNotLazy, imgLongAlt, imgAltFile, imgSrcs,
    emptyAnchors, genericAnchors, blankNoRel, internalOut, externalOut,
    insecureForms, metaRefresh, viewportBad,
    doctype: /^\s*(<!--[\s\S]*?-->\s*)*<!doctype html/i.test(String(rawHtml).slice(0, 2000)),
    charset: !!($('meta[charset]').length || /charset=/i.test(String($('meta[http-equiv="Content-Type"]').attr('content') || ''))),
    ogTitle: !!$('meta[property="og:title"]').attr('content'),
    ogImage: !!$('meta[property="og:image"]').attr('content'),
    twitterCard: !!$('meta[name="twitter:card"]').attr('content'),
    favicon: !!$('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]').length,
    lorem: /lorem ipsum dolor sit amet/i.test(allText),
    renderBlocking, cssCount, scriptCount,
    domNodes: $('*').length,
    htmlBytes: bodyBytes || htmlLength || 0,
    textRatio: (bodyBytes || htmlLength) ? Math.round((allText.length / (bodyBytes || htmlLength)) * 1000) / 1000 : null,
    textHash: text.length >= 50 ? crypto.createHash('sha1').update(text.toLowerCase()).digest('hex').slice(0, 20) : null,
    simhash: sh,
    schema: sc.nodes,
    schemaNoContext: sc.withoutContext,
  };
}
