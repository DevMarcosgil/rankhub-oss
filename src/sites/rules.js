// Pure rules for native sites (GHL parity wave 2, lane 11): slugs, safe URLs, colors, numbers. No database, no network.
// Everything a person can type into a page is cleaned here before it is stored, and escaped again when it is drawn
// (src/sites/blocks.js), so a bad value has to get past two separate checks to reach a visitor.

// Same shape as CrmError (src/crm/store.js): the staff tool pages turn `.crm` errors into a 4xx message instead of a 500.
export class SiteRuleError extends Error {
  constructor(message, status = 400) { super(message); this.name = 'SiteRuleError'; this.crm = true; this.statusCode = status; }
}
export const bad = (message, status = 400) => { throw new SiteRuleError(message, status); };

export const SITE_KINDS = ['website', 'funnel', 'blog', 'store', 'webinar'];
export const STEP_KINDS = ['page', 'optin', 'sales', 'order', 'upsell', 'thanks', 'webinar_reg', 'webinar_room', 'webinar_replay'];
// Words a page slug may not use: they are routes of the public site itself.
export const RESERVED_SLUGS = new Set(['blog', 'store', 'cart', 'checkout', 'webinar', 'rss', 'rss.xml', 'sitemap', 'sitemap.xml', 'robots', 'robots.txt', 'preview', 'share', 'api', 'static', 'admin']);
const SITE_RESERVED = new Set(['static', 'api', 'admin', 'login', 'signup', 'embed', 'timer', 'new', 'templates']);

export function slugOf(v, { label = 'Address', max = 60, allowEmpty = false } = {}) {
  const s = String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/g, '');
  if (!s && !allowEmpty) bad(`${label} needs letters or numbers`);
  return s;
}
// W5.3 D-A4-003: a page address may be nested, like services/roofing (up to 3 parts). Every part is cleaned like a single address; the first part
// is checked against the site's own routes, so /blog/x or /cart/x can never be a page.
export const MAX_PATH_DEPTH = 3;
export function pageSlug(v) {
  const parts = String(v ?? '').split('/').map((p) => slugOf(p, { label: 'Page address', allowEmpty: true, max: 40 })).filter(Boolean);
  if (!parts.length) bad('Page address needs letters or numbers');
  if (parts.length > MAX_PATH_DEPTH) bad(`A page address can have up to ${MAX_PATH_DEPTH} parts, like services/roofing/repair`);
  if (parts.length === 1) parts[0] = slugOf(v, { label: 'Page address' });
  for (const p of parts) if (p.startsWith('_')) bad('A page address cannot start with an underscore');
  if (RESERVED_SLUGS.has(parts[0])) bad(`"${parts[0]}" is used by the site itself. Pick another page address`);
  const s = parts.join('/');
  if (s.length > 60) bad('A page address can be up to 60 characters in all, slashes included');
  return s;
}
export function siteSlug(v) {
  const s = slugOf(v, { label: 'Site address', max: 50 });
  if (s.length < 3) bad('Site address needs at least 3 characters');
  if (SITE_RESERVED.has(s)) bad(`"${s}" is reserved. Pick another site address`);
  return s;
}

export function text(v, { max = 200, min = 0, label = 'Text', multiline = false } = {}) {
  let s = String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (!multiline) s = s.replace(/\s*\n+\s*/g, ' ');
  s = s.trim();
  if (s.length < min) bad(`${label} is required`);
  if (s.length > max) bad(`${label} is too long (up to ${max} characters)`);
  return s;
}
export function int(v, { min = 0, max = 100000, def = 0, label = 'Number' } = {}) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n)) bad(`${label} must be a whole number`);
  if (n < min || n > max) bad(`${label} must be between ${min} and ${max}`);
  return n;
}
export const flag = (v) => v === true || v === 1 || ['1', 'true', 'on', 'yes'].includes(String(v).toLowerCase());
export function pick(v, options, def, label = 'Choice') {
  if (v === undefined || v === null || v === '') return def;
  if (!options.includes(v)) bad(`${label} must be one of: ${options.join(', ')}`);
  return v;
}
export function color(v, def = '') {
  const s = String(v ?? '').trim();
  if (!s) return def;
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(s)) bad('Colors are written like #1f6feb');
  return s.toLowerCase();
}

// A web address a visitor's browser will be sent to. Only https, http, mailto, tel, a path on this site, an #anchor, or
// the two site shortcuts page:<slug> and next: (the next funnel step). Anything else (javascript:, data:, //host) is refused.
export function href(v, { label = 'Link', allowEmpty = true, shortcuts = true, httpsOnly = false } = {}) {
  const s = String(v ?? '').trim();
  if (!s) { if (allowEmpty) return ''; bad(`${label} is required`); }
  if (s.length > 1000 || /[\u0000-\u001f\u007f\s"'<>\\`]/.test(s)) bad(`${label} is not a valid address`);
  if (s === 'next:' && shortcuts) return s;
  if (shortcuts && /^page:[a-z0-9][a-z0-9-]{0,59}(?:\/[a-z0-9][a-z0-9-]{0,59}){0,2}$/.test(s)) return s;
  if (/^#[a-z][a-z0-9_-]{0,59}$/i.test(s)) return s;
  if (/^\/(?!\/)[^\s]*$/.test(s)) return s;
  if (/^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(s) || /^tel:\+?[0-9().\-]{3,30}$/i.test(s)) return s;
  if (/^sms:\+?[0-9().\-]{3,30}(?:\?body=[A-Za-z0-9%._~!*()-]{1,300})?$/i.test(s)) return s; // click-to-text (D-A4-013): the number and an optional percent-encoded message
  let u;
  try { u = new URL(s); } catch { bad(`${label} must start with https://, mailto:, tel:, / or #`); }
  if (!(u.protocol === 'https:' || (!httpsOnly && u.protocol === 'http:'))) bad(`${label} must start with https://`);
  if (u.username || u.password) bad(`${label} must not contain a login`);
  return u.toString();
}
// An image or media address: https or a path on this site. Never data: or javascript:.
export function mediaUrl(v, { label = 'Image address', allowEmpty = true } = {}) {
  const s = String(v ?? '').trim();
  if (!s) { if (allowEmpty) return ''; bad(`${label} is required`); }
  if (s.length > 1000 || /[\u0000-\u001f\u007f\s"'<>\\`]/.test(s)) bad(`${label} is not a valid address`);
  if (/^\/(?!\/)/.test(s)) return s;
  let u;
  try { u = new URL(s); } catch { bad(`${label} must start with https://`); }
  if (u.protocol !== 'https:') bad(`${label} must start with https://`);
  return u.toString();
}

// ----- custom CSS (667): owner-written, so it is narrowed rather than trusted. -----
export function cleanCss(v, { max = 20000 } = {}) {
  const s = String(v ?? '').replace(/\r\n?/g, '\n');
  if (s.length > max) bad(`Custom CSS is too long (up to ${max} characters)`);
  if (s.includes('<')) bad('Custom CSS cannot contain the < character');
  if (/@import|expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|<\/?style/i.test(s)) bad('Custom CSS cannot use @import, expression(), javascript: or behavior');
  for (const m of s.matchAll(/url\(\s*([^)]*)\)/gi)) {
    const u = m[1].trim().replace(/^['"]|['"]$/g, '');
    if (!/^https:\/\/[^\s'"()<>\\]+$/i.test(u)) bad('Custom CSS url() must be an https:// address');
  }
  return s.trim();
}

// ----- video (YouTube / Vimeo by id, or a direct file) -----
export function parseVideo(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const h = u.hostname.replace(/^www\./, '').toLowerCase();
  let m;
  if ((h === 'youtube.com' || h === 'm.youtube.com') && u.pathname === '/watch' && /^[A-Za-z0-9_-]{11}$/.test(u.searchParams.get('v') || '')) return { type: 'youtube', id: u.searchParams.get('v'), url: s };
  if (h === 'youtu.be' && (m = /^\/([A-Za-z0-9_-]{11})$/.exec(u.pathname))) return { type: 'youtube', id: m[1], url: s };
  if ((h === 'youtube.com') && (m = /^\/(?:embed|shorts)\/([A-Za-z0-9_-]{11})$/.exec(u.pathname))) return { type: 'youtube', id: m[1], url: s };
  if ((h === 'vimeo.com') && (m = /^\/(\d{5,12})$/.exec(u.pathname))) return { type: 'vimeo', id: m[1], url: s };
  if ((h === 'player.vimeo.com') && (m = /^\/video\/(\d{5,12})$/.exec(u.pathname))) return { type: 'vimeo', id: m[1], url: s };
  if (/\.(mp4|webm|mov)$/i.test(u.pathname) && !u.username && !u.password) return { type: 'file', url: u.toString(), ext: u.pathname.split('.').pop().toLowerCase() };
  return null;
}

// ----- cleaning a pasted/typed list ("one per line") -----
export function lines(v, { max = 10, each = 120, label = 'List' } = {}) {
  const arr = Array.isArray(v) ? v : String(v ?? '').split(/\r?\n/);
  const out = arr.map((x) => text(x, { max: each, label })).filter(Boolean);
  if (out.length > max) bad(`${label} can have up to ${max} lines`);
  return out;
}

export const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
// JSON placed inside a <script> block or an attribute: nothing in it can close the tag.
export const jsonForScript = (o) => JSON.stringify(o).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
