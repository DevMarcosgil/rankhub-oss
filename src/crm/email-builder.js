// r13-crm BQ-19 (GHL #44): the campaign email builder. Our own block editor (GrapesJS was not vendored: a form-driven
// block list fits the server-rendered EJS shell, works without JavaScript and on a phone, and adds no dependency).
//
// A campaign's email is a list of blocks (JSON in crm_campaigns.blocks). Every block is validated on save; the one block
// that takes raw HTML is passed through sanitizeHtml() on save AND again on render. The rendered email is table-based
// HTML with inline styles (what mail clients accept), plus a plain-text rendering that goes in crm_campaigns.body so the
// existing snapshot / draft path keeps working unchanged.
//
// Nothing here sends anything. Saving, previewing and snapshotting a campaign never touches the email transport; the
// Outbound email switch (src/crm/email-out.js) is the only way out and it is not called from this file.
import crypto from 'node:crypto';
import { fail, str } from './store.js';
import { config } from '../config.js'; // W6.1 D-A6-016: the checkout block only links to this app's own payment links
import { JOB_KEYS, CUSTOMER_KEYS } from './job-merge.js';
import { MERGE_KEYS, WHOLE_TOKEN } from './merge-tokens.js'; // W1.5 D-A1-124
import { parseItems, videoThumb, SOCIAL_NETWORKS, SOCIAL_COLORS } from './email-rules-w23.js'; // W2.3 GHL-291

export const BLOCK_TYPES = ['heading', 'text', 'button', 'image', 'divider', 'spacer', 'html', 'countdown', 'columns', 'social', 'video', 'menu', 'product', 'checkout'];
export const BLOCK_LABELS = { heading: 'Heading', text: 'Text', button: 'Button', image: 'Image', divider: 'Divider', spacer: 'Spacer', html: 'HTML (cleaned)', countdown: 'Countdown timer', columns: 'Columns (2 or 3)', social: 'Social icons', video: 'Video (picture that opens it)', menu: 'Menu (row of links)', product: 'Product card', checkout: 'Checkout link (payment link)' };
export const MAX_BLOCKS = 60;
export const IMPORTED_HTML_MAX = 100000;
const ALIGNS = ['left', 'center', 'right'];
const HEX = /^#[0-9a-f]{6}$/i;

// ---------- HTML sanitizer (server side, allow-list) ----------
// Every tag and attribute is re-serialized from an allow-list, so nothing the input says reaches the output verbatim:
// unknown tags are dropped (their text kept), script-like containers are dropped with their content, attributes are
// allow-listed per tag, URLs must be http(s) (links may also be mailto:/tel:), styles are allow-listed per property, and
// closing tags only close what this sanitizer opened (stray </table> cannot break out of the email layout).
const ALLOWED = new Set(['a', 'b', 'strong', 'i', 'em', 'u', 's', 'p', 'br', 'div', 'span', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'blockquote', 'hr', 'img', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'center', 'small', 'sup', 'sub']);
const VOID = new Set(['br', 'hr', 'img']);
// Containers whose CONTENT is dropped too (script bodies, styles, frames, foreign markup, form controls).
const DROP = new Set(['script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'noscript', 'noembed', 'noframes', 'template', 'svg', 'math', 'textarea', 'select', 'option', 'title', 'head', 'xmp', 'plaintext', 'xml', 'base', 'link', 'meta']);
const GLOBAL_ATTRS = new Set(['style', 'align', 'title', 'dir', 'width', 'height', 'colspan', 'rowspan', 'valign', 'bgcolor', 'border', 'cellpadding', 'cellspacing']);
const TAG_ATTRS = { a: new Set(['href', 'target']), img: new Set(['src', 'alt']) };
const STYLE_PROPS = new Set(['color', 'background-color', 'background', 'font-size', 'font-weight', 'font-style', 'font-family', 'text-align', 'text-decoration', 'line-height', 'letter-spacing', 'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'border', 'border-top', 'border-bottom', 'border-left', 'border-right', 'border-radius', 'border-collapse', 'width', 'max-width', 'height', 'display', 'vertical-align']);
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', tab: '\t', newline: '\n', nbsp: ' ', lpar: '(', rpar: ')', sol: '/', bsol: '\\', semi: ';', comma: ',', period: '.', excl: '!', num: '#', equals: '=' };

export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    const v = NAMED[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}
export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Text between tags: keep well-formed entities (they render as text), escape everything else that could open markup.
const escapeText = (s) => String(s).replace(/&(?!(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});)/gi, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const MERGE_ONLY = /^\{\{\s*[a-z]+\.[a-z0-9_]{1,40}\s*\}\}$/i;

// A URL attribute as the browser will read it: entities decoded, control characters and whitespace removed.
export function safeUrl(raw, { link = false } = {}) {
  const v = decodeEntities(String(raw ?? '')).replace(/[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, '');
  if (!v) return '';
  if (link && MERGE_ONLY.test(v)) return v; // {{link.xxxxxxxxxx}} trigger links, resolved per contact at snapshot
  if (link && /^(mailto|tel):[^<>"']+$/i.test(v)) return v;
  if (!/^https?:\/\//i.test(v)) return '';
  try { const u = new URL(v); return ['http:', 'https:'].includes(u.protocol) && u.hostname ? u.href : ''; } catch { return ''; }
}
function safeStyle(raw) {
  const out = [];
  for (const decl of decodeEntities(raw).replace(/\/\*[\s\S]*?\*\//g, '').split(';')) {
    const i = decl.indexOf(':'); if (i < 1) continue;
    const prop = decl.slice(0, i).trim().toLowerCase(); const val = decl.slice(i + 1).trim();
    if (!STYLE_PROPS.has(prop) || !val || val.length > 200) continue;
    if (/[\\<>@`]|url\s*\(|expression|javascript|vbscript|behaviou?r|binding|import/i.test(val)) continue;
    if (/\(/.test(val) && !/^(?:[#\w\s.,%'"-]|(?:rgba?|hsla?)\([\d\s.,%]+\))*$/i.test(val)) continue;
    if (!/^[#\w\s.,%'"()-]+$/.test(val)) continue;
    out.push(`${prop}: ${val}`);
  }
  return out.join('; ');
}
function safeAttr(tag, name, raw) {
  const v = decodeEntities(raw ?? '');
  if (name === 'href') return safeUrl(v, { link: true });
  if (name === 'src') return safeUrl(v);
  if (name === 'style') return safeStyle(v);
  if (name === 'target') return v === '_blank' ? '_blank' : '';
  if (['width', 'height', 'colspan', 'rowspan', 'border', 'cellpadding', 'cellspacing'].includes(name)) return /^\d{1,4}%?$/.test(v.trim()) ? v.trim() : '';
  if (name === 'bgcolor') return /^#?[0-9a-z]{3,20}$/i.test(v.trim()) ? v.trim() : '';
  if (['align', 'valign'].includes(name)) return /^(left|right|center|top|middle|bottom|justify)$/i.test(v.trim()) ? v.trim().toLowerCase() : '';
  if (name === 'dir') return /^(ltr|rtl|auto)$/i.test(v.trim()) ? v.trim().toLowerCase() : '';
  return v.slice(0, 300); // title, alt: plain text, escaped on output
}
const ATTR_RE = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

export function sanitizeHtml(input, { maxLength = 20000 } = {}) {
  const html = String(input ?? '').slice(0, maxLength * 2);
  let out = ''; let i = 0; const stack = [];
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { out += escapeText(html.slice(i)); break; }
    if (lt > i) out += escapeText(html.slice(i, lt));
    i = lt;
    if (html.startsWith('<!--', i)) { const e = html.indexOf('-->', i + 4); i = e < 0 ? n : e + 3; continue; }
    if (/^<[!?]/.test(html.slice(i, i + 2))) { const e = html.indexOf('>', i); i = e < 0 ? n : e + 1; continue; }
    const close = html[i + 1] === '/';
    const nameM = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(html.slice(i + (close ? 2 : 1), i + (close ? 2 : 1) + 40));
    if (!nameM) { out += '&lt;'; i += 1; continue; }
    // Find the end of the tag, respecting quoted attribute values.
    let j = i + (close ? 2 : 1) + nameM[0].length; let q = null;
    for (; j < n; j++) { const c = html[j]; if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === '>') break; }
    const tagEnd = j < n ? j + 1 : n;
    const name = nameM[0].toLowerCase();
    const attrText = html.slice(i + (close ? 2 : 1) + nameM[0].length, j);
    i = tagEnd;
    if (close) {
      const at = stack.lastIndexOf(name);
      if (at >= 0) { while (stack.length > at) out += `</${stack.pop()}>`; }
      continue;
    }
    if (DROP.has(name)) {
      if (VOID.has(name) || /\/\s*$/.test(attrText) || ['base', 'link', 'meta'].includes(name)) continue;
      const re = new RegExp(`</${name}\\s*>`, 'i'); const rest = html.slice(i); const m = re.exec(rest);
      i = m ? i + m.index + m[0].length : n;
      continue;
    }
    if (!ALLOWED.has(name)) continue; // unknown tag: drop the tag, keep the text that follows
    const attrs = [];
    for (const m of attrText.matchAll(ATTR_RE)) {
      const an = m[1].toLowerCase();
      if (!(GLOBAL_ATTRS.has(an) || TAG_ATTRS[name]?.has(an))) continue;
      const v = safeAttr(name, an, m[2] ?? m[3] ?? m[4] ?? '');
      if (v === '' && an !== 'alt') continue;
      if (attrs.some(a => a[0] === an)) continue;
      attrs.push([an, v]);
    }
    if (name === 'a' && attrs.some(a => a[0] === 'target')) attrs.push(['rel', 'noopener noreferrer']);
    if (name === 'img' && !attrs.some(a => a[0] === 'src')) continue;
    out += `<${name}${attrs.map(([k, v]) => ` ${k}="${escapeHtml(v)}"`).join('')}>`;
    if (!VOID.has(name)) stack.push(name);
  }
  while (stack.length) out += `</${stack.pop()}>`;
  return out.slice(0, maxLength * 3);
}

// ---------- blocks ----------
const pick = (v, list, dflt) => (list.includes(v) ? v : dflt);
// W6.1 D-A6-016: the address of one of our payment links, /pay/<32 hex>. On this app's own host when one is configured, so a campaign cannot
// carry a look-alike address. The code in the address is the link's own secret: the block holds it, like a button holds any link.
export function isPayLinkUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (!['http:', 'https:'].includes(u.protocol) || !/^\/pay\/[a-f0-9]{32}\/?$/.test(u.pathname) || u.search || u.hash) return false;
    const app = config.appUrl ? new URL(config.appUrl).host : '';
    return !app || u.host === app;
  } catch { return false; }
}
function oneBlock(b, i) {
  if (!b || typeof b !== 'object') fail(400, `Block ${i + 1} is invalid`);
  const type = String(b.type || '');
  if (!BLOCK_TYPES.includes(type)) fail(400, `Block ${i + 1}: unknown block type ${type.slice(0, 20)}`);
  const align = pick(String(b.align || ''), ALIGNS, type === 'button' || type === 'image' ? 'center' : 'left');
  switch (type) {
    case 'heading': return { type, text: str(b.text, { max: 200, min: 1, label: `Block ${i + 1} heading` }), level: pick(Number(b.level) || 1, [1, 2, 3], 1), align };
    case 'text': return { type, text: str(b.text, { max: 5000, min: 1, label: `Block ${i + 1} text` }), align };
    case 'button': {
      const url = safeUrl(b.url, { link: true });
      if (!url) fail(400, `Block ${i + 1}: the button needs an http(s), mailto: or tel: address`);
      const color = HEX.test(String(b.color || '')) ? String(b.color) : '';
      return { type, label: str(b.label, { max: 80, min: 1, label: `Block ${i + 1} button label` }), url, align, ...(color ? { color } : {}) };
    }
    case 'image': {
      const src = safeUrl(b.src);
      if (!src) fail(400, `Block ${i + 1}: the image needs an http(s) address`);
      const url = b.url ? safeUrl(b.url, { link: true }) : '';
      if (b.url && !url) fail(400, `Block ${i + 1}: the image link must be an http(s) address`);
      const width = Math.max(40, Math.min(600, Number(b.width) || 600));
      return { type, src, alt: str(b.alt, { max: 200, label: `Block ${i + 1} alt text` }), url, width, align };
    }
    case 'divider': return { type };
    case 'spacer': return { type, height: Math.max(8, Math.min(80, Number(b.height) || 24)) };
    case 'html': {
      // W2.2 D-A2-116: an imported email keeps its whole layout in one cleaned HTML block, so it may be larger than a hand-written one.
      const imported = b.imported === true; const cap = imported ? IMPORTED_HTML_MAX : 20000;
      const raw = str(b.html, { max: cap, min: 1, label: `Block ${i + 1} HTML` });
      return { type, html: sanitizeHtml(raw, { maxLength: cap }), ...(imported ? { imported: true } : {}) };
    }
    case 'countdown': { // GHL lane 12 (296): a saved countdown timer, drawn as a ticking image per recipient
      const id = Number(b.timer_id);
      if (!Number.isSafeInteger(id) || id <= 0) fail(400, `Block ${i + 1}: choose a countdown timer`);
      return { type, timer_id: id, alt: str(b.alt, { max: 200, label: `Block ${i + 1} alt text` }) || 'Countdown', align };
    }
    case 'columns': { // W2.3 GHL-291: two or three side-by-side columns, each a title, a text and an optional button
      const raw = Array.isArray(b.cols) ? b.cols : [1, 2, 3].map((n) => ({ title: b[`col_${n}_title`], text: b[`col_${n}_text`], button_label: b[`col_${n}_button`], button_url: b[`col_${n}_url`] })).filter((c) => String(c.title || c.text || '').trim());
      if (raw.length < 2 || raw.length > 3) fail(400, `Block ${i + 1}: use 2 or 3 columns`);
      const cols = raw.map((c, n) => {
        const title = str(c.title, { max: 120, label: `Block ${i + 1} column ${n + 1} title` }); const text = str(c.text, { max: 1500, label: `Block ${i + 1} column ${n + 1} text` });
        if (!title && !text) fail(400, `Block ${i + 1}: column ${n + 1} is empty`);
        const label = str(c.button_label, { max: 60, label: `Block ${i + 1} column ${n + 1} button` }); const url = c.button_url ? safeUrl(c.button_url, { link: true }) : '';
        if (label && !url) fail(400, `Block ${i + 1}: column ${n + 1} button needs an http(s), mailto: or tel: address`);
        return { title, text, ...(label ? { button_label: label, button_url: url } : {}) };
      });
      return { type, cols };
    }
    case 'social': return { type, items: parseItems(b.items, { max: 8, what: 'social link', networks: true, safeUrl }), align };
    case 'menu': return { type, items: parseItems(b.items, { max: 6, what: 'menu link', safeUrl }), align: pick(String(b.align || ''), ALIGNS, 'center') };
    case 'video': {
      const url = safeUrl(b.url, { link: true });
      if (!url || !/^https?:/i.test(url)) fail(400, `Block ${i + 1}: the video needs an https:// address`);
      const src = b.src ? safeUrl(b.src) : videoThumb(url);
      if (!src) fail(400, `Block ${i + 1}: add a picture address for the video (only YouTube links get one automatically)`);
      return { type, url, src, alt: str(b.alt, { max: 200, label: `Block ${i + 1} alt text` }) || 'Play video', width: Math.max(40, Math.min(600, Number(b.width) || 560)), align: pick(String(b.align || ''), ALIGNS, 'center') };
    }
    case 'product': {
      const src = b.src ? safeUrl(b.src) : '';
      if (b.src && !src) fail(400, `Block ${i + 1}: the product picture must be an http(s) address`);
      const url = safeUrl(b.url, { link: true });
      if (!url || !/^https?:|^mailto:|^tel:/i.test(url)) fail(400, `Block ${i + 1}: the product needs a link`);
      return { type, title: str(b.title, { max: 120, min: 1, label: `Block ${i + 1} product name` }), price: str(b.price, { max: 30, label: `Block ${i + 1} price` }), description: str(b.description, { max: 300, label: `Block ${i + 1} description` }), src, alt: str(b.alt, { max: 200, label: `Block ${i + 1} alt text` }), url, button_label: str(b.button_label, { max: 40, label: `Block ${i + 1} button` }) || 'View', align: 'center' };
    }
    case 'checkout': { // W6.1 D-A6-016: a card that opens one of our payment links (a product or a cart already chosen on the link)
      const url = safeUrl(b.url, { link: true });
      if (!url || !isPayLinkUrl(url)) fail(400, `Block ${i + 1}: the checkout block needs one of your payment link addresses (it looks like ${String(config.appUrl || 'https://your-site').replace(/\/+$/, '')}/pay/ and the link's code). Copy it when you make the link on Payments, Payment links.`);
      return { type, title: str(b.title, { max: 120, min: 1, label: `Block ${i + 1} product name` }), price: str(b.price, { max: 30, label: `Block ${i + 1} price` }), description: str(b.description, { max: 300, label: `Block ${i + 1} description` }), url, button_label: str(b.button_label || b.label, { max: 40, label: `Block ${i + 1} button` }) || 'Pay now', align: 'center' };
    }
    default: return fail(400, 'Unknown block');
  }
}
export function parseBlocks(input) {
  let v = input;
  if (typeof v === 'string') { try { v = JSON.parse(v || '[]'); } catch { fail(400, 'Blocks must be valid JSON'); } }
  if (v && !Array.isArray(v) && Array.isArray(v.blocks)) v = v.blocks;
  if (!Array.isArray(v)) fail(400, 'Blocks must be a list');
  if (v.length > MAX_BLOCKS) fail(400, `Use up to ${MAX_BLOCKS} blocks`);
  return v.map(oneBlock);
}
export function readBlocks(json) {
  if (!json) return [];
  try { const v = JSON.parse(json); return Array.isArray(v) ? v.map((b, i) => { try { return oneBlock(b, i); } catch { return null; } }).filter(Boolean) : []; } catch { return []; }
}
// One block from an HTML form (the editor's add / update forms post flat fields).
export function blockFromForm(b) {
  const type = String(b.block_type || b.type || '');
  return oneBlock({ type, text: b.text, level: b.level, align: b.align, label: b.label, url: b.url, color: b.color, src: b.src, alt: b.alt, width: b.width, height: b.height, html: b.html, timer_id: b.timer_id, items: b.items, price: b.price, description: b.description, title: b.title, button_label: b.button_label,
    col_1_title: b.col_1_title, col_1_text: b.col_1_text, col_1_button: b.col_1_button, col_1_url: b.col_1_url, col_2_title: b.col_2_title, col_2_text: b.col_2_text, col_2_button: b.col_2_button, col_2_url: b.col_2_url,
    col_3_title: b.col_3_title, col_3_text: b.col_3_text, col_3_button: b.col_3_button, col_3_url: b.col_3_url }, Number(b.index) || 0);
}

// ---------- merge fields ----------
// Every {{ns.key}} the builder knows how to fill. contact.* are the contact columns plus the project's custom contact
// fields; custom.* are the project's custom values; link.* are trigger links (10 hex). Anything else is reported.
export const CONTACT_KEYS = ['name', 'first_name', 'email', 'phone', 'company'];
// W1.3 D-A1-035: the contact's company record, in this project only.
export const COMPANY_KEYS = ['name', 'domain', 'phone', 'address'];
const MERGE_TOKEN = /^[a-z]+\.[a-z0-9_]{1,40}$/i;
// W1.5 D-A1-124: the token as the sanitizer leaves it in a text part (quotes are entities there); it may carry a fallback.
const decodeToken = (t) => t.replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'");
const okToken = (t) => MERGE_TOKEN.test(t) || WHOLE_TOKEN.test(decodeToken(t));
export function mergeTokens(text) {
  return [...String(text ?? '').matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map(m => m[1]);
}
export function blockTexts(blocks) {
  const out = [];
  for (const b of blocks) {
    for (const k of ['text', 'label', 'url', 'alt', 'html', 'src', 'title', 'price', 'description', 'button_label']) if (b[k]) out.push(String(b[k]));
    for (const c of b.cols || []) for (const k of ['title', 'text', 'button_label', 'button_url']) if (c[k]) out.push(String(c[k]));
    for (const it of b.items || []) for (const k of ['label', 'url']) if (it[k]) out.push(String(it[k]));
  }
  return out;
}
export function checkMergeFields(texts, { contactFields = [], customValues = [], triggerLinks = [] } = {}) {
  const known = { contact: new Set([...CONTACT_KEYS, ...MERGE_KEYS.contact, ...contactFields]), company: new Set(COMPANY_KEYS), custom: new Set(customValues), link: new Set(triggerLinks), job: new Set(JOB_KEYS), customer: new Set(CUSTOMER_KEYS), // lane J: job and customer fields
    user: new Set(MERGE_KEYS.user), location: new Set(MERGE_KEYS.location), right_now: new Set(MERGE_KEYS.right_now), appointment: new Set(MERGE_KEYS.appointment), calendar: new Set(MERGE_KEYS.calendar) }; // W1.5 D-A1-124
  const used = new Set(); const unknown = new Set();
  for (const t of texts) for (const tok of mergeTokens(t)) {
    used.add(tok);
    const m = /^([a-z_]+)\.([A-Za-z0-9_.]{1,70}?)(?:\s*\|\s*default\s*:\s*(?:"[^"]{0,200}"|'[^']{0,200}'))?$/i.exec(decodeToken(tok));
    if (!m || !known[m[1].toLowerCase()]?.has(m[2])) unknown.add(tok);
  }
  return { used: [...used], unknown: [...unknown], ok: unknown.size === 0 };
}

// ---------- rendering ----------
// merge(text) returns the text with merge fields filled (raw, unescaped); render() escapes after merging, so a contact
// value can never inject markup. link(url, n) may rewrite the n-th http(s) link (click tracking); preview leaves them.
const para = (t) => escapeHtml(t).replace(/\r?\n/g, '<br>');
async function renderBlock(b, { merge, link, links, brand, countdown }) {
  const m = async (t) => merge(String(t ?? ''));
  const track = async (rawUrl) => {
    const u = await m(rawUrl);
    const real = safeUrl(u, { link: true });
    if (!real || !/^https?:/i.test(real)) return real;
    links.push(real);
    return link(real, links.length - 1);
  };
  const font = brand?.font ? `font-family:'${brand.font}',Arial,Helvetica,sans-serif` : 'font-family:Arial,Helvetica,sans-serif'; // 296: the default brand board's font
  switch (b.type) {
    case 'heading': {
      const size = { 1: 26, 2: 21, 3: 18 }[b.level] || 26;
      return `<h${b.level} style="margin:0 0 12px;${font};font-size:${size}px;line-height:1.25;text-align:${b.align}">${para(await m(b.text))}</h${b.level}>`;
    }
    case 'text': {
      const paras = (await m(b.text)).split(/\r?\n\s*\r?\n/).map(p => p.trim()).filter(Boolean);
      return paras.map(p => `<p style="margin:0 0 14px;${font};font-size:16px;line-height:1.5;text-align:${b.align}">${para(p)}</p>`).join('');
    }
    case 'button': {
      const href = await track(b.url);
      const bg = b.color || brand?.primary || '#1f2937';
      const radius = Number.isInteger(brand?.radius) ? brand.radius : 6;
      return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:6px 0 16px"><tr><td align="${b.align}"><a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 22px;border-radius:${radius}px;background:${bg};color:#ffffff;${font};font-size:16px;font-weight:bold;text-decoration:none">${escapeHtml(await m(b.label))}</a></td></tr></table>`;
    }
    case 'image': {
      const img = `<img src="${escapeHtml(b.src)}" alt="${escapeHtml(await m(b.alt))}" width="${b.width}" style="display:block;max-width:100%;height:auto;border:0;margin:0 auto">`;
      const href = b.url ? await track(b.url) : '';
      return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 16px"><tr><td align="${b.align}">${href ? `<a href="${escapeHtml(href)}">${img}</a>` : img}</td></tr></table>`;
    }
    case 'countdown': {
      const src = countdown ? await countdown(b.timer_id) : '';
      if (!src) return '';
      return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 16px"><tr><td align="${b.align}"><img src="${escapeHtml(src)}" alt="${escapeHtml(await m(b.alt))}" width="480" style="display:block;max-width:100%;height:auto;border:0;margin:0 auto"></td></tr></table>`;
    }
    case 'divider': return '<hr style="border:0;border-top:1px solid #e5e7eb;margin:18px 0">';
    case 'spacer': return `<div style="height:${b.height}px;line-height:${b.height}px">&nbsp;</div>`;
    case 'html': {
      // Re-sanitize on render (a row edited in the database is never trusted), fill merge fields with escaped values,
      // then route http(s) links through link().
      let html = sanitizeHtml(b.html);
      // r13 review: only a well-formed {{ns.key}} is filled, so a "token" spanning an attribute and the text after it
      // can never cut a quote out of the sanitized markup.
      const toks = [...new Set(mergeTokens(html))].filter(okToken);
      for (const t of toks) { const v = escapeHtml(await merge(`{{${decodeToken(t)}}}`)); html = html.split(`{{${t}}}`).join(v); }
      const parts = []; let last = 0;
      for (const mm of html.matchAll(/ href="([^"]*)"/g)) {
        parts.push(html.slice(last, mm.index));
        const raw = decodeEntities(mm[1]);
        const real = safeUrl(raw, { link: true });
        let out = real;
        if (real && /^https?:/i.test(real)) { links.push(real); out = link(real, links.length - 1); }
        parts.push(out ? ` href="${escapeHtml(out)}"` : '');
        last = mm.index + mm[0].length;
      }
      parts.push(html.slice(last));
      return `<div style="${font};font-size:16px;line-height:1.5">${parts.join('')}</div>`;
    }
    case 'columns': { // W2.3 GHL-291
      const w = Math.floor(100 / b.cols.length);
      const cells = [];
      for (const c of b.cols) {
        let cell = '';
        if (c.title) cell += `<h3 style="margin:0 0 8px;${font};font-size:18px;line-height:1.3">${para(await m(c.title))}</h3>`;
        if (c.text) cell += `<p style="margin:0 0 12px;${font};font-size:15px;line-height:1.5">${para(await m(c.text))}</p>`;
        if (c.button_label) cell += `<a href="${escapeHtml(await track(c.button_url))}" style="display:inline-block;padding:9px 16px;border-radius:${Number.isInteger(brand?.radius) ? brand.radius : 6}px;background:${brand?.primary || '#1f2937'};color:#ffffff;${font};font-size:14px;font-weight:bold;text-decoration:none">${escapeHtml(await m(c.button_label))}</a>`;
        cells.push(`<td width="${w}%" valign="top" style="padding:0 8px;width:${w}%">${cell}</td>`);
      }
      return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 16px"><tr>${cells.join('')}</tr></table>`;
    }
    case 'social': {
      const pills = [];
      for (const it of b.items) pills.push(`<a href="${escapeHtml(await track(it.url))}" style="display:inline-block;margin:0 4px 6px;padding:7px 12px;border-radius:16px;background:${SOCIAL_COLORS[it.network] || '#374151'};color:#ffffff;${font};font-size:13px;font-weight:bold;text-decoration:none">${escapeHtml(SOCIAL_NETWORKS[it.network] || it.network)}</a>`);
      return `<p style="margin:0 0 16px;text-align:${b.align}">${pills.join('')}</p>`;
    }
    case 'menu': {
      const links = [];
      for (const it of b.items) links.push(`<a href="${escapeHtml(await track(it.url))}" style="${font};font-size:14px;font-weight:bold;color:${brand?.primary || '#1f2937'};text-decoration:none;padding:0 10px">${escapeHtml(await m(it.label))}</a>`);
      return `<p style="margin:0 0 16px;text-align:${b.align};border-top:1px solid #e5e7eb;border-bottom:1px solid #e5e7eb;padding:10px 0">${links.join('')}</p>`;
    }
    case 'video': {
      const href = await track(b.url);
      return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 16px"><tr><td align="${b.align}"><a href="${escapeHtml(href)}" style="text-decoration:none"><img src="${escapeHtml(b.src)}" alt="${escapeHtml(await m(b.alt))}" width="${b.width}" style="display:block;max-width:100%;height:auto;border:0;margin:0 auto"></a><p style="margin:8px 0 0;${font};font-size:14px;text-align:${b.align}"><a href="${escapeHtml(href)}" style="color:${brand?.primary || '#1f2937'};font-weight:bold">&#9654; Watch the video</a></p></td></tr></table>`;
    }
    case 'product': {
      const href = await track(b.url);
      const img = b.src ? `<img src="${escapeHtml(b.src)}" alt="${escapeHtml(await m(b.alt || b.title))}" width="260" style="display:block;max-width:100%;height:auto;border:0;margin:0 auto 10px">` : '';
      return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 16px;border:1px solid #e5e7eb;border-radius:6px"><tr><td align="center" style="padding:16px">${img}<h3 style="margin:0 0 6px;${font};font-size:18px">${escapeHtml(await m(b.title))}</h3>${b.price ? `<p style="margin:0 0 6px;${font};font-size:16px;font-weight:bold">${escapeHtml(await m(b.price))}</p>` : ''}${b.description ? `<p style="margin:0 0 12px;${font};font-size:14px;line-height:1.4">${para(await m(b.description))}</p>` : ''}<a href="${escapeHtml(href)}" style="display:inline-block;padding:10px 20px;border-radius:${Number.isInteger(brand?.radius) ? brand.radius : 6}px;background:${brand?.primary || '#1f2937'};color:#ffffff;${font};font-size:15px;font-weight:bold;text-decoration:none">${escapeHtml(await m(b.button_label))}</a></td></tr></table>`;
    }
    case 'checkout': { // W6.1 D-A6-016
      const href = await track(b.url);
      return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 16px;border:1px solid #e5e7eb;border-radius:6px"><tr><td align="center" style="padding:16px"><h3 style="margin:0 0 6px;${font};font-size:18px">${escapeHtml(await m(b.title))}</h3>${b.price ? `<p style="margin:0 0 6px;${font};font-size:16px;font-weight:bold">${escapeHtml(await m(b.price))}</p>` : ''}${b.description ? `<p style="margin:0 0 12px;${font};font-size:14px;line-height:1.4">${para(await m(b.description))}</p>` : ''}<a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 24px;border-radius:${Number.isInteger(brand?.radius) ? brand.radius : 6}px;background:${brand?.primary || '#1f2937'};color:#ffffff;${font};font-size:16px;font-weight:bold;text-decoration:none">${escapeHtml(await m(b.button_label))}</a></td></tr></table>`;
    }
    default: return '';
  }
}
// style 'plain'(lane J, content style Plain text): no logo, no brand colours, no grey frame; short and personal.
export async function renderEmail(blocks, { subject = '', merge = async (t) => t, link = (u) => u, footer = '', brand: brandIn = null, countdown = null, style = 'marketing' } = {}) {
  const brand = style === 'plain' ? null : brandIn;
  const links = [];
  const inner = [];
  const logo = brand?.logo_url && safeUrl(brand.logo_url) ? `<p style="margin:0 0 16px;text-align:center"><img src="${escapeHtml(safeUrl(brand.logo_url))}" alt="${escapeHtml(brand.logo_alt || '')}" style="max-width:200px;height:auto;border:0"></p>` : ''; // 296: the default brand board's logo
  if (logo) inner.push(logo);
  for (const b of blocks) inner.push(await renderBlock(b, { merge, link, links, brand, countdown }));
  const foot = footer ? `<p style="margin:18px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.4;color:#6b7280;text-align:center">${para(footer)}</p>` : '';
  if (style === 'plain') {
    return { html: `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(await merge(subject))}</title></head><body style="margin:0;padding:16px;background:#ffffff;color:#1f2937">${inner.join('')}${foot}</body></html>`, links };
  }
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(await merge(subject))}</title></head>`
    + '<body style="margin:0;padding:0;background:#f4f4f5">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5"><tr><td align="center" style="padding:16px 8px">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:6px"><tr><td style="padding:24px;color:#1f2937">'
    + inner.join('') + foot
    + '</td></tr></table></td></tr></table></body></html>';
  return { html, links };
}
// Plain-text rendering (merge fields left in place: the snapshot fills them per contact).
export function renderText(blocks) {
  const out = [];
  for (const b of blocks) {
    if (b.type === 'heading' || b.type === 'text') out.push(b.text);
    else if (b.type === 'button') out.push(`${b.label}: ${b.url}`);
    else if (b.type === 'image') { if (b.alt || b.url) out.push([b.alt, b.url].filter(Boolean).join(': ')); }
    else if (b.type === 'divider') out.push('----');
    else if (b.type === 'columns') out.push(b.cols.map((c) => [c.title, c.text, c.button_label && `${c.button_label}: ${c.button_url}`].filter(Boolean).join('\n')).join('\n\n'));
    else if (b.type === 'social') out.push(b.items.map((it) => `${SOCIAL_NETWORKS[it.network] || it.network}: ${it.url}`).join('\n'));
    else if (b.type === 'menu') out.push(b.items.map((it) => `${it.label}: ${it.url}`).join('\n'));
    else if (b.type === 'video') out.push(`${b.alt}: ${b.url}`);
    else if (b.type === 'checkout') out.push([b.title, b.price, b.description, `${b.button_label}: ${b.url}`].filter(Boolean).join('\n'));
    else if (b.type === 'product') out.push([b.title, b.price, b.description, `${b.button_label}: ${b.url}`].filter(Boolean).join('\n'));
    else if (b.type === 'html') { const t = decodeEntities(sanitizeHtml(b.html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h\d|li|tr)>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/\n{3,}/g, '\n\n').trim(); if (t) out.push(t); }
  }
  return out.join('\n\n').slice(0, 10000);
}
export const newClickToken = () => crypto.randomBytes(16).toString('hex');
