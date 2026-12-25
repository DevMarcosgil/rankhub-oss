// SERP snippet pixel widths (SERP Snippet Preview). Pure, no imports: the same source is inlined into the page
// for live typing (quick-tools.js reads this file and strips the `export` keywords), so the browser and the
// server truncate identically.
//
// Widths are Arial advance widths in 1/1000 em (the Helvetica-metric AFM table Arial was designed to match).
// pixel width = sum(advance) / 1000 * font size. Google renders result titles at about 20px and descriptions
// at about 14px; the visible limits are roughly 600px for a title and 920px (desktop) / 680px (mobile) for a
// description. These are estimates: Google changes fonts and limits without notice, and bold query terms are
// measured at the regular width.
export const ARIAL = {
  ' ': 278, '!': 278, '"': 355, '#': 556, '$': 556, '%': 889, '&': 667, "'": 191, '(': 333, ')': 333, '*': 389, '+': 584,
  ',': 278, '-': 333, '.': 278, '/': 278, '0': 556, '1': 556, '2': 556, '3': 556, '4': 556, '5': 556, '6': 556, '7': 556,
  '8': 556, '9': 556, ':': 278, ';': 278, '<': 584, '=': 584, '>': 584, '?': 556, '@': 1015,
  A: 667, B: 667, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 500, K: 667, L: 556, M: 833, N: 722, O: 778,
  P: 667, Q: 778, R: 722, S: 667, T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
  '[': 278, '\\': 278, ']': 278, '^': 469, '_': 556, '`': 333,
  a: 556, b: 556, c: 500, d: 556, e: 556, f: 278, g: 556, h: 556, i: 222, j: 222, k: 500, l: 222, m: 833, n: 556, o: 556,
  p: 556, q: 556, r: 333, s: 500, t: 278, u: 556, v: 500, w: 722, x: 500, y: 500, z: 500,
  '{': 334, '|': 260, '}': 334, '~': 584, '–': 556, '—': 1000, '’': 222, '‘': 222, '“': 333, '”': 333,
  '…': 1000, '·': 278, '›': 333, '©': 737, '®': 737,
};
export const DEFAULT_ADVANCE = 556;
export const SERP_LIMITS = {
  title: { font: 20, desktop: 600, mobile: 600 },
  description: { font: 14, desktop: 920, mobile: 680 },
};
export const ELLIPSIS = '...';

export function textWidth(text, fontPx) {
  let units = 0;
  for (const ch of String(text || '')) units += ARIAL[ch] ?? DEFAULT_ADVANCE;
  return Math.round((units / 1000) * fontPx * 10) / 10;
}

// Cut where Google would: the longest prefix that fits with the ellipsis, backed off to the last word boundary
// (unless that throws away more than a third of the room), trailing punctuation trimmed, then "...".
export function truncateToWidth(text, fontPx, limitPx) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const full = textWidth(s, fontPx);
  if (full <= limitPx) return { text: s, truncated: false, width: full, fullWidth: full };
  const room = limitPx - textWidth(ELLIPSIS, fontPx);
  let w = 0; let cut = 0;
  const chars = [...s];
  for (let i = 0; i < chars.length; i++) {
    const cw = ((ARIAL[chars[i]] ?? DEFAULT_ADVANCE) / 1000) * fontPx;
    if (w + cw > room) break;
    w += cw; cut = i + 1;
  }
  let head = chars.slice(0, cut).join('');
  const sp = head.lastIndexOf(' ');
  if (sp > head.length * 0.66) head = head.slice(0, sp);
  head = head.replace(/[\s,;:\-–—|·]+$/, '');
  const out = head + ELLIPSIS;
  return { text: out, truncated: true, width: textWidth(out, fontPx), fullWidth: full };
}

export function measureSnippet({ title = '', description = '' } = {}, device = 'desktop') {
  const d = device === 'mobile' ? 'mobile' : 'desktop';
  const t = truncateToWidth(title, SERP_LIMITS.title.font, SERP_LIMITS.title[d]);
  const desc = truncateToWidth(description, SERP_LIMITS.description.font, SERP_LIMITS.description[d]);
  return {
    device: d,
    title: { ...t, chars: [...String(title || '').trim()].length, limit: SERP_LIMITS.title[d] },
    description: { ...desc, chars: [...String(description || '').trim()].length, limit: SERP_LIMITS.description[d] },
  };
}

// "https://www.example.com/roofing/flat-roof/" -> "example.com › roofing › flat-roof"
export function breadcrumb(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  let u;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return raw; }
  const parts = u.pathname.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  return [u.hostname.replace(/^www\./, ''), ...parts].join(' › ');
}

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// HTML-escaped text with the query's words (3+ letters) wrapped in <b>, case-insensitive, whole words.
export function boldTerms(text, keyword) {
  const words = String(keyword || '').toLowerCase().split(/[^a-z0-9À-ɏ]+/).filter((w) => w.length >= 3);
  const safe = escHtml(text);
  if (!words.length) return safe;
  const re = new RegExp(`(^|[^a-z0-9])(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=$|[^a-z0-9])`, 'gi');
  return safe.replace(re, (m, pre, w) => `${pre}<b>${w}</b>`);
}
