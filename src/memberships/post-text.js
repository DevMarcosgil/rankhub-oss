// src/memberships/post-text.js - the pure text rules of GHL parity Batch C (W8.2 D-A4-129, D-A4-130, D-A4-124).
// No database, no network: finding @member / #channel / #course tokens in a post, finding the first link and the
// video it points at, and the sanitised custom CSS a group may carry. The database half (which member a name is,
// which channel a word is) lives in community.js and resolves the tokens this file finds.

// ---------- links (D-A4-130) ----------
const URL_RE = /https?:\/\/[^\s<>"')\]]+/i;
export function firstUrl(text) {
  const m = URL_RE.exec(String(text ?? ''));
  if (!m) return null;
  return m[0].replace(/[.,;:!?]+$/, '');
}
const YT_RE = /(?:youtube\.com\/(?:watch\?[^#\s]*v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{6,20})/;
const VIMEO_RE = /vimeo\.com\/(\d{5,20})/;
// A video card is made from the address alone: no fetch, no key. A YouTube thumbnail has a stable address pattern;
// Vimeo's does not, so a Vimeo card carries no picture.
export function videoEmbed(url) {
  const s = String(url ?? '');
  const yt = YT_RE.exec(s);
  if (yt) return { provider: 'youtube', id: yt[1], thumb: `https://i.ytimg.com/vi/${yt[1]}/hqdefault.jpg` };
  const vm = VIMEO_RE.exec(s);
  if (vm) return { provider: 'vimeo', id: vm[1], thumb: null };
  return null;
}

// ---------- tags (D-A4-129) ----------
// A member tag is @ followed by a display name: letters, spaces and the marks names carry, at most four words.
// A hash tag is # followed by one word (letters, numbers, dashes, underscores). Which member / channel / course a
// token means is decided by the caller against the project's own rows; a token that matches nothing stays text.
const MEMBER_TOKEN_RE = /@([A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ.'-]*(?: [A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ.'-]*){0,3})/g;
const HASH_TOKEN_RE = /#([\p{L}\p{N}][\p{L}\p{N}_-]{1,59})/gu;
export function findTagTokens(text) {
  const s = String(text ?? '');
  const out = [];
  for (const m of s.matchAll(MEMBER_TOKEN_RE)) out.push({ kind: 'member', name: m[1].trim(), raw: m[0], start: m.index, end: m.index + m[0].length });
  for (const m of s.matchAll(HASH_TOKEN_RE)) out.push({ kind: 'hash', name: m[1], raw: m[0], start: m.index, end: m.index + m[0].length });
  return out.sort((a, b) => a.start - b.start);
}
// The name a hash token is matched by: lower case, dashes and underscores read as spaces ("#roof-care" ~ "Roof Care").
export const hashName = (name) => String(name ?? '').toLowerCase().replace(/[-_]+/g, ' ').trim();
export const nameKey = (name) => String(name ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
// Split a body into plain parts and link parts for the page. resolved: [{ start, end, kind, ref_id, label }] in
// body order; anything not resolved stays plain text, exactly as written.
export function splitByTags(text, resolved = []) {
  const s = String(text ?? '');
  const parts = [];
  let at = 0;
  for (const r of [...resolved].sort((a, b) => a.start - b.start)) {
    if (r.start < at) continue;
    if (r.start > at) parts.push({ t: 'text', v: s.slice(at, r.start) });
    parts.push({ t: 'link', kind: r.kind, ref_id: r.ref_id, v: s.slice(r.start, r.end) });
    at = r.end;
  }
  if (at < s.length) parts.push({ t: 'text', v: s.slice(at) });
  return parts.length ? parts : [{ t: 'text', v: s }];
}

// The card a fetched page makes: its own Open Graph words first, the plain title and description after. Relative
// image addresses are resolved against the page. Everything is clipped and stripped of markup.
export function previewFromHtml(html, pageUrl) {
  const s = String(html ?? '').slice(0, 512 * 1024);
  const meta = (key) => {
    const m = new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*>`, 'i').exec(s) || new RegExp(`<meta[^>]+content=["'][^"']*["'][^>]*(?:property|name)=["']${key}["']`, 'i').exec(s);
    if (!m) return null;
    const c = /content=["']([^"']*)["']/i.exec(m[0]);
    return c ? c[1].trim() : null;
  };
  const titleTag = /<title[^>]*>([^<]*)<\/title>/i.exec(s);
  const clean = (v, max) => (v ? String(v).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, max) || null : null);
  let image = meta('og:image');
  if (image) { try { image = new URL(image, pageUrl).toString(); } catch { image = null; } }
  return { title: clean(meta('og:title') || (titleTag && titleTag[1]), 300), description: clean(meta('og:description') || meta('description'), 600), image_url: image && /^https:\/\//i.test(image) ? image.slice(0, 1000) : null };
}

// ---------- group tab labels (D-A4-124) ----------
export const TAB_LABEL_KEYS = ['posts', 'leaderboard', 'channels'];
export function parseTabLabels(raw) {
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
  if (!v || typeof v !== 'object') return null;
  const out = {};
  for (const k of TAB_LABEL_KEYS) {
    const s = String(v[k] ?? '').replace(/[<>&"]/g, '').trim().slice(0, 40);
    if (s) out[k] = s;
  }
  return Object.keys(out).length ? out : null;
}

// ---------- custom CSS (D-A4-124) ----------
// Custom CSS is limited on purpose: a short list of selectors that exist on the group page and a short list of
// paint-only properties (colours, spacing, corners, weight). No positioning, no sizing, no addresses (url()),
// no script-shaped values, and no selector that could reach outside the group page. What survives is re-printed
// from the parsed parts, never passed through raw, and the page scopes every rule under the group's own class.
// Custom JavaScript is not offered at all.
export const CSS_SELECTORS = ['h1', 'h2', 'h3', 'p', 'a', 'button', '.panel', '.post', '.cmt', '.chip', '.btn', '.who', '.body', '.list', '.row', '.flash', '.muted'];
export const CSS_PROPS = ['color', 'background', 'background-color', 'border-color', 'border-radius', 'font-weight', 'font-style', 'letter-spacing', 'padding', 'padding-top', 'padding-bottom', 'margin', 'margin-top', 'margin-bottom', 'text-transform'];
const CSS_VALUE_BAD = /url\s*\(|expression|javascript:|[<>&;{}]|!important/i;
export function sanitizeCss(css) {
  const out = [];
  for (const m of String(css ?? '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = m[1].split(',').map((s) => s.trim()).filter((s) => CSS_SELECTORS.includes(s));
    if (!selectors.length) continue;
    const decls = [];
    for (const d of m[2].split(';')) {
      const at = d.indexOf(':');
      if (at < 1) continue;
      const prop = d.slice(0, at).trim().toLowerCase();
      const value = d.slice(at + 1).trim();
      if (!CSS_PROPS.includes(prop) || !value || value.length > 120 || CSS_VALUE_BAD.test(value)) continue;
      decls.push(`${prop}: ${value}`);
    }
    if (decls.length) out.push(`${selectors.join(', ')} { ${decls.join('; ')} }`);
  }
  return out.join('\n').slice(0, 4000);
}
// Prefix every rule of already-sanitised CSS with the page scope class, so one group's CSS cannot paint another page.
export function scopeCss(css, scopeClass) {
  return String(css ?? '').split('\n').filter(Boolean).map((rule) => {
    const at = rule.indexOf('{');
    if (at < 0) return '';
    const selectors = rule.slice(0, at).split(',').map((s) => `.${scopeClass} ${s.trim()}`).join(', ');
    return `${selectors} ${rule.slice(at)}`;
  }).join('\n');
}
