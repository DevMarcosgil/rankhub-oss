// GHL parity W5.3 (site and funnel builder tools): the pure parts. No database, no network.
// Nothing a person types is ever stored or drawn as HTML here: embeds are cut down to an allow-list of video hosts and rebuilt from
// an id, rich text is a small line language drawn through the same escaping as every other text, JSON-LD is parsed and written back
// out as JSON, and values taken from the address of the page are put into the finished HTML as escaped text only.
import { bad, esc, text, int, flag, pick, color, href, mediaUrl, slugOf, jsonForScript } from './rules.js';

// ---------- fields every element and section shares (the builder draws its forms from this list) ----------
const F = (key, label, type, extra = {}) => ({ key, label, type, ...extra });
export const ANIMS = ['none', 'fade', 'slide-up', 'slide-left', 'slide-right', 'zoom'];
export const HOVERS = ['none', 'lift', 'grow', 'glow'];
export const SHADOWS = ['none', 'soft', 'medium', 'strong'];
export const COMMON_FIELDS = [
  F('hide_tablet', 'Hide on tablets', 'bool'),
  F('start_hidden', 'Start hidden (a button can show it)', 'bool'),
  F('anim', 'Entrance animation', 'select', { options: ANIMS, def: 'none' }),
  F('anim_delay', 'Animation delay in milliseconds', 'int', { min: 0, max: 3000, def: 0 }),
  F('hover', 'Hover effect', 'select', { options: HOVERS, def: 'none' }),
  F('bg_color', 'Background color (#rrggbb)', 'text', { max: 7 }),
  F('gradient_from', 'Gradient from (#rrggbb)', 'text', { max: 7 }),
  F('gradient_to', 'Gradient to (#rrggbb)', 'text', { max: 7 }),
  F('gradient_angle', 'Gradient angle in degrees', 'int', { min: 0, max: 360, def: 180 }),
  F('shadow', 'Shadow', 'select', { options: SHADOWS, def: 'none' }),
  F('border_w', 'Border width in pixels', 'int', { min: 0, max: 20, def: 0 }),
  F('border_color', 'Border color (#rrggbb)', 'text', { max: 7 }),
  F('radius', 'Corner radius in pixels', 'int', { min: 0, max: 80, def: 0 }),
  F('blur', 'Blur what is behind it, in pixels', 'int', { min: 0, max: 24, def: 0 }),
  F('pad_px', 'Inner space in pixels', 'int', { min: 0, max: 120, def: 0 }),
  F('font', 'Font (system, serif, rounded, or the name of an uploaded font)', 'text', { max: 40 }),
];
const SHADOW_CSS = { soft: '0 2px 8px rgba(0,0,0,.15)', medium: '0 6px 18px rgba(0,0,0,.22)', strong: '0 14px 36px rgba(0,0,0,.32)' };

const COMMON_DEFAULTS = { hide_tablet: false, start_hidden: false, anim: 'none', anim_delay: 0, hover: 'none', bg_color: '', gradient_from: '', gradient_to: '', gradient_angle: 180, shadow: 'none', border_w: 0, border_color: '', radius: 0, blur: 0, pad_px: 0, font: '' };
// Reads the shared fields out of `raw` into a new object (so unknown keys never pass through).
export function cleanCommon(raw) {
  const r = raw || {};
  const out = {
    hide_tablet: flag(r.hide_tablet), start_hidden: flag(r.start_hidden),
    anim: pick(r.anim, ANIMS, 'none', 'Animation'), anim_delay: int(r.anim_delay, { min: 0, max: 3000, def: 0, label: 'Animation delay' }),
    hover: pick(r.hover, HOVERS, 'none', 'Hover effect'),
    bg_color: color(r.bg_color, ''), gradient_from: color(r.gradient_from, ''), gradient_to: color(r.gradient_to, ''),
    gradient_angle: int(r.gradient_angle, { min: 0, max: 360, def: 180, label: 'Gradient angle' }),
    shadow: pick(r.shadow, SHADOWS, 'none', 'Shadow'), border_w: int(r.border_w, { min: 0, max: 20, def: 0, label: 'Border width' }),
    border_color: color(r.border_color, ''), radius: int(r.radius, { min: 0, max: 80, def: 0, label: 'Corner radius' }),
    blur: int(r.blur, { min: 0, max: 24, def: 0, label: 'Blur' }), pad_px: int(r.pad_px, { min: 0, max: 120, def: 0, label: 'Inner space' }),
    font: text(r.font, { max: 40, label: 'Font' }),
  };
  if (out.font && !/^[A-Za-z0-9 _-]{1,40}$/.test(out.font)) bad('A font name uses letters, numbers, spaces, - and _');
  if (!!out.gradient_from !== !!out.gradient_to) bad('A gradient needs both colors');
  for (const [k, d] of Object.entries(COMMON_DEFAULTS)) if (out[k] === d) delete out[k]; // only what was changed is stored
  return out;
}

// Inline style for the shared fields. Every value was cleaned above, so nothing here can carry a quote, a bracket or a url().
export function commonStyle(e, fonts = {}) {
  const s = [];
  if (e.gradient_from && e.gradient_to) s.push(`background-image:linear-gradient(${Number(e.gradient_angle ?? 180)}deg,${e.gradient_from},${e.gradient_to})`);
  else if (e.bg_color) s.push(`background-color:${e.bg_color}`);
  if (SHADOW_CSS[e.shadow]) s.push(`box-shadow:${SHADOW_CSS[e.shadow]}`);
  if (e.border_w) s.push(`border:${Number(e.border_w)}px solid ${e.border_color || 'currentColor'}`);
  if (e.radius) s.push(`border-radius:${Number(e.radius)}px`);
  if (e.blur) s.push(`backdrop-filter:blur(${Number(e.blur)}px)`);
  if (e.pad_px) s.push(`padding:${Number(e.pad_px)}px`);
  const f = fontFamily(e.font, fonts);
  if (f) s.push(`font-family:${f}`);
  return s.join(';');
}
export function fontFamily(name, fonts = {}) {
  const n = String(name || '');
  if (!n) return '';
  if (fonts.builtin?.[n]) return fonts.builtin[n].replace(/"/g, "'");
  if (fonts.custom?.has(n)) return `'${n}',sans-serif`; // the name was checked to letters, numbers, spaces - and _
  return '';
}
export function commonAttrs(e) {
  const a = [];
  if (e.anim && e.anim !== 'none') a.push(`data-anim="${esc(e.anim)}"`);
  if (e.anim_delay) a.push(`data-delay="${Number(e.anim_delay)}"`);
  if (e.start_hidden) a.push('hidden');
  return a.join(' ');
}
export const commonClasses = (e) => `${e.hide_tablet ? ' ht' : ''}${e.hover && e.hover !== 'none' ? ` hv-${e.hover}` : ''}`;

// ---------- video: Wistia, Loom and a pasted embed code, cut down to an allow-list (D-A4-016) ----------
export const EMBED_HOSTS = ['fast.wistia.net', 'fast.wistia.com', 'loom.com', 'www.loom.com'];
// `v` is an address or a pasted <iframe ...> snippet. Only the src is read, and only an allow-listed host with a plain id path
// survives; the page rebuilds its own <iframe> from that id. Returns { type, id } or null.
export function parseEmbed(v) {
  let s = String(v ?? '').trim();
  if (!s) return null;
  if (/^</.test(s)) {
    const m = /<iframe\b[^>]*?\bsrc\s*=\s*(?:"([^"]{1,500})"|'([^']{1,500})')/i.exec(s);
    if (!m) return null;
    s = (m[1] || m[2]).replace(/&amp;/g, '&');
  }
  if (s.length > 600) return null;
  let u;
  try { u = new URL(s.startsWith('//') ? `https:${s}` : s); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const h = u.hostname.toLowerCase();
  let m;
  if ((h === 'fast.wistia.net' || h === 'fast.wistia.com') && (m = /^\/embed\/(?:iframe|medias)\/([a-z0-9]{10})(?:\.json)?$/.exec(u.pathname))) return { type: 'wistia', id: m[1] };
  if ((h.endsWith('.wistia.com') || h === 'wistia.com') && (m = /^\/medias\/([a-z0-9]{10})$/.exec(u.pathname))) return { type: 'wistia', id: m[1] };
  if ((h === 'loom.com' || h === 'www.loom.com') && (m = /^\/(?:share|embed)\/([a-f0-9]{32})$/.exec(u.pathname))) return { type: 'loom', id: m[1] };
  return null;
}
export function embedIframe(p, title) {
  const t = esc(title || 'Video');
  if (p.type === 'wistia') return `<div class="rh-embed"><iframe src="https://fast.wistia.net/embed/iframe/${p.id}" title="${t}" loading="lazy" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>`;
  if (p.type === 'loom') return `<div class="rh-embed"><iframe src="https://www.loom.com/embed/${p.id}" title="${t}" loading="lazy" allow="fullscreen; picture-in-picture" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>`;
  return '';
}
// A section's background video: a file only, looping and muted, with an overlay of the section color.
export function bgVideo(v) {
  const s = mediaUrl(v, { label: 'Background video' });
  if (!s) return '';
  let path = s;
  try { path = new URL(s, 'https://x').pathname; } catch { bad('Background video is not a valid address'); }
  if (!/\.(mp4|webm)$/i.test(path)) bad('Background video must be an .mp4 or .webm file');
  return s;
}

// ---------- values from the address of the page (D-A4-025) ----------
const TOKEN = /\{\{\s*url\.([a-z][a-z0-9_]{0,29})\s*(?:\|([^{}]{0,80}))?\}\}/g;
export const hasToken = (s) => /\{\{\s*url\./.test(String(s ?? ''));
export function paramValue(query, name) {
  const raw = query && Object.hasOwn(query, name) ? query[name] : '';
  const v = Array.isArray(raw) ? raw[0] : raw;
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
}
// For HTML that is already escaped: the typed text stays as written; the value from the address goes in escaped, never as markup.
export function fillHtml(html, query) {
  if (!hasToken(html)) return html;
  return String(html).replace(TOKEN, (_m, name, def) => { const v = paramValue(query, name); return v ? esc(v) : (def || '').trim(); });
}
// For an address: the value is percent-encoded, and the finished address has to pass the same check as any typed link.
export function fillHref(h, query) {
  if (!hasToken(h)) return h;
  const filled = String(h).replace(TOKEN, (_m, name, def) => encodeURIComponent(paramValue(query, name) || (def || '').trim()));
  try { return href(filled, { shortcuts: false }) || '#'; } catch { return '#'; }
}

// ---------- rich text: quotes, nested lists, code, highlight (D-A4-023) ----------
// Lines: "> quote", "- item" / "* item" / "1. item" (two spaces of indent per level, 3 levels), ``` fences code, a blank line ends a block.
// `inline` is the page's own inline renderer (bold and links, everything escaped).
export function richBlocks(src, inline, highlight = '') {
  const mark = highlight ? ` style="background:${highlight}"` : '';
  const span = (s) => String(s).split(/(==[^=\n]{1,200}==)/).map((p) => { const m = /^==([^=\n]+)==$/.exec(p); return m ? `<mark${mark}>${inline(m[1])}</mark>` : inline(p); }).join('');
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = []; let i = 0;
  while (i < lines.length) {
    const ln = lines[i];
    if (/^```/.test(ln)) {
      const code = []; i += 1;
      while (i < lines.length && !/^```/.test(lines[i])) { code.push(lines[i]); i += 1; }
      i += 1;
      out.push(`<pre><code>${esc(code.slice(0, 200).join('\n'))}</code></pre>`);
    } else if (/^>\s?/.test(ln)) {
      const q = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { q.push(lines[i].replace(/^>\s?/, '')); i += 1; }
      out.push(`<blockquote>${q.join('\n').split(/\n{2,}/).map((p) => `<p>${span(p).replace(/\n/g, '<br>')}</p>`).join('')}</blockquote>`);
    } else if (/^( {2}){0,2}(?:[-*]|\d{1,3}\.)\s+\S/.test(ln)) {
      const items = [];
      while (i < lines.length && /^( {2}){0,2}(?:[-*]|\d{1,3}\.)\s+\S/.test(lines[i])) {
        const m = /^((?: {2}){0,2})([-*]|\d{1,3}\.)\s+(.*)$/.exec(lines[i]);
        items.push({ depth: m[1].length / 2, ordered: /\d/.test(m[2]), body: m[3] });
        i += 1;
      }
      out.push(listHtml(items, span));
    } else if (!ln.trim()) { i += 1; } else {
      const p = [];
      while (i < lines.length && lines[i].trim() && !/^(```|>|( {2}){0,2}(?:[-*]|\d{1,3}\.)\s+\S)/.test(lines[i])) { p.push(lines[i]); i += 1; }
      out.push(`<p>${span(p.join('\n')).replace(/\n/g, '<br>')}</p>`);
    }
  }
  return out.join('');
}
function listHtml(items, span) {
  let html = ''; const stack = [];
  const close = () => { const t = stack.pop(); html += `</li></${t}>`; };
  for (const it of items) {
    const tag = it.ordered ? 'ol' : 'ul';
    if (!stack.length) { html += `<${tag}>`; stack.push(tag); html += '<li>'; }
    else if (it.depth > stack.length - 1) { html += `<${tag}><li>`; stack.push(tag); }
    else {
      while (stack.length - 1 > it.depth) close();
      html += '</li><li>';
    }
    html += span(it.body);
  }
  while (stack.length) close();
  return html;
}

// ---------- JSON-LD schema markup (D-A4-005) ----------
export const SCHEMA_TYPES = ['LocalBusiness', 'Organization', 'RoofingContractor', 'HomeAndConstructionBusiness', 'GeneralContractor', 'RealEstateAgent', 'ProfessionalService'];
// A page's own JSON-LD: must be valid JSON, an object (or list of objects) with an @type, small, and it is written back out
// from the parsed value, so what is stored is data and never a fragment of markup.
export function cleanSchema(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (s.length > 8000) bad('Schema markup is too long (up to 8000 characters)');
  let o;
  try { o = JSON.parse(s); } catch { bad('Schema markup is not valid JSON'); }
  const list = Array.isArray(o) ? o : [o];
  if (!list.length || list.length > 5 || !list.every((x) => x && typeof x === 'object' && !Array.isArray(x) && typeof x['@type'] === 'string' && x['@type'])) bad('Schema markup must be an object with an @type (or a short list of them)');
  return JSON.stringify(o);
}
export function cleanBusiness(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const t = (k, max, label) => text(b[k], { max, label });
  const out = {
    auto: flag(b.auto), type: pick(b.type, SCHEMA_TYPES, 'LocalBusiness', 'Business type'),
    name: t('name', 120, 'Business name'), phone: t('phone', 30, 'Business phone'), email: t('email', 120, 'Business email'),
    street: t('street', 120, 'Street'), city: t('city', 80, 'City'), region: t('region', 40, 'State'), postal: t('postal', 12, 'ZIP code'),
    url: href(b.url, { label: 'Business web address', shortcuts: false, httpsOnly: true }), logo: mediaUrl(b.logo, { label: 'Logo' }),
    same_as: (Array.isArray(b.same_as) ? b.same_as : String(b.same_as ?? '').split(/\r?\n/)).map((x) => String(x).trim()).filter(Boolean).slice(0, 8).map((x) => href(x, { label: 'Profile address', shortcuts: false, httpsOnly: true })),
  };
  if (out.phone && !/^\+?[0-9().\-\s]{3,30}$/.test(out.phone)) bad('Business phone uses digits and + ( ) . - only');
  if (out.email && !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(out.email)) bad('Business email is not valid');
  if (out.auto && !out.name) bad('Automatic schema markup needs the business name');
  return out;
}
// Built from what the owner typed; a field left empty is simply left out. Nothing is guessed or filled in.
export function autoSchema(biz, pageUrl) {
  if (!biz || !biz.auto || !biz.name) return null;
  const o = { '@context': 'https://schema.org', '@type': biz.type || 'LocalBusiness', name: biz.name };
  if (biz.url || pageUrl) o.url = biz.url || pageUrl;
  if (biz.phone) o.telephone = biz.phone;
  if (biz.email) o.email = biz.email;
  if (biz.logo) o.logo = biz.logo;
  if (biz.street || biz.city || biz.region || biz.postal) {
    o.address = { '@type': 'PostalAddress', ...(biz.street ? { streetAddress: biz.street } : {}), ...(biz.city ? { addressLocality: biz.city } : {}), ...(biz.region ? { addressRegion: biz.region } : {}), ...(biz.postal ? { postalCode: biz.postal } : {}) };
  }
  if (biz.same_as?.length) o.sameAs = biz.same_as;
  return o;
}
export const ldScript = (obj, nonce) => `<script type="application/ld+json" nonce="${esc(nonce || '')}">${jsonForScript(obj)}</script>`;

// ---------- cookie banner (D-A4-004) ----------
export const EU_COUNTRIES = new Set(['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO', 'GB', 'CH']);
export function cleanCookie(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const cookies = (Array.isArray(c.cookies) ? c.cookies : []).slice(0, 20).map((k) => ({
    name: text(k?.name, { max: 60, min: 1, label: 'Cookie name' }), purpose: text(k?.purpose, { max: 160, label: 'Cookie purpose' }),
    category: pick(k?.category, ['necessary', 'analytics', 'marketing'], 'necessary', 'Cookie category'), expires: text(k?.expires, { max: 30, label: 'Cookie lifetime' }),
  }));
  return {
    enabled: flag(c.enabled), region: pick(c.region, ['all', 'eu'], 'all', 'Where to show it'), position: pick(c.position, ['bottom', 'center'], 'bottom', 'Position'),
    title: text(c.title, { max: 80, label: 'Banner title' }) || 'Cookies', body: text(c.body, { max: 500, label: 'Banner text', multiline: true }) || 'We use cookies to run this site and, if you agree, to measure visits and show you relevant offers.',
    accept_label: text(c.accept_label, { max: 30, label: 'Accept button' }) || 'Accept all', reject_label: text(c.reject_label, { max: 30, label: 'Reject button' }) || 'Reject all', choices_label: text(c.choices_label, { max: 30, label: 'Choices button' }) || 'Choices',
    policy_url: href(c.policy_url, { label: 'Privacy policy address', shortcuts: false, httpsOnly: true }),
    offer_analytics: c.offer_analytics === undefined ? true : flag(c.offer_analytics), offer_marketing: c.offer_marketing === undefined ? true : flag(c.offer_marketing),
    gate_code: flag(c.gate_code), code_category: pick(c.code_category, ['analytics', 'marketing'], 'analytics', 'Tracking code category'), cookies,
  };
}
// Whether to draw the banner for this visitor. An unknown country always shows it (the safe side).
export const bannerApplies = (cookie, country) => !!cookie?.enabled && (cookie.region !== 'eu' || !country || EU_COUNTRIES.has(String(country).toUpperCase()));
// Owner code held back until the visitor agrees to its category: it sits inert inside a <template> and is released by the page script.
export function gatedCode(code, cookie, applies) {
  if (!code) return '';
  if (!cookie?.gate_code || !applies) return code;
  return `<template data-rh-consent="${esc(cookie.code_category)}">${code}</template>`;
}
export function cookieBanner(c, nonce) {
  void nonce;
  const rows = (c.cookies || []).map((k) => `<tr><td>${esc(k.name)}</td><td>${esc(k.purpose)}</td><td>${esc(k.category)}</td><td>${esc(k.expires)}</td></tr>`).join('');
  const choice = (key, label) => `<label class="rh-ck-opt"><input type="checkbox" data-rh-ck="${key}"> ${label}</label>`;
  return `<div class="rh-ck rh-ck-${esc(c.position)}" id="rh-ck" role="dialog" aria-modal="false" aria-label="${esc(c.title)}" hidden>
<div class="rh-ck-box"><h2>${esc(c.title)}</h2><p>${esc(c.body)}${c.policy_url ? ` <a href="${esc(c.policy_url)}" target="_blank" rel="noopener nofollow">Privacy policy</a>` : ''}</p>
<div class="rh-ck-choices" hidden><label class="rh-ck-opt"><input type="checkbox" checked disabled> Necessary (always on)</label>${c.offer_analytics ? choice('a', 'Analytics') : ''}${c.offer_marketing ? choice('m', 'Marketing') : ''}${rows ? `<table><thead><tr><th>Cookie</th><th>Purpose</th><th>Type</th><th>Lasts</th></tr></thead><tbody>${rows}</tbody></table>` : ''}<button type="button" class="btn btn-solid" data-rh-ck-act="save">Save my choices</button></div>
<div class="rh-ck-btns"><button type="button" class="btn btn-solid" data-rh-ck-act="accept">${esc(c.accept_label)}</button><button type="button" class="btn btn-outline" data-rh-ck-act="reject">${esc(c.reject_label)}</button><button type="button" class="btn btn-outline" data-rh-ck-act="choices">${esc(c.choices_label)}</button></div></div></div>`;
}

// ---------- custom fonts (D-A4-012) ----------
export const MAX_FONTS = 6;
export const MAX_FONT_BYTES = 400 * 1024;
export const FONT_TYPES = { woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf' };
// The kind of file is read from its first bytes, never from its name or from what the browser said it was.
export function fontKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  const head = buf.subarray(0, 4).toString('latin1');
  if (head === 'wOF2') return 'woff2';
  if (head === 'wOFF') return 'woff';
  if (head === 'OTTO') return 'otf';
  if (head === 'true' || buf.readUInt32BE(0) === 0x00010000) return 'ttf';
  return '';
}
export function cleanFontName(v) {
  const s = String(v ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/.test(s)) bad('A font name uses letters, numbers, spaces, - and _ (up to 40)');
  if (['system', 'serif', 'rounded', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'inherit', 'initial'].includes(s.toLowerCase())) bad('Pick a name that is not a built-in font');
  return s;
}
export function cleanFontList(v) {
  return (Array.isArray(v) ? v : []).slice(0, MAX_FONTS).filter((f) => f && /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/.test(String(f.name)) && /^\d{1,15}$/.test(String(f.id)) && FONT_TYPES[f.ext]).map((f) => ({ name: String(f.name), id: String(f.id), ext: f.ext }));
}
// ---------- the new elements ----------
export const SOCIAL = ['facebook', 'instagram', 'x', 'linkedin', 'youtube', 'tiktok', 'pinterest', 'google', 'yelp', 'nextdoor'];
export const SLIDER_MODES = ['slider', 'logos', 'carousel'];
export const BUTTON_ACTIONS = ['link', 'download', 'toggle'];
