// src/field/rich-text.js — Roofr L3 (RX-w3-24): the safe rich text of a proposal text section. Pure: no database, no imports.
//
// A text section with format 'rich' stores a small Markdown subset as plain text, never HTML:
//   **bold**   *italic*   __underline__   [label](https://link)   - bullet line   1. numbered line
//   {small}text{/small}  {large}..{/large}  {huge}..{/huge}      (3 size presets, normal is the default)
//   {color:brand}text{/color}                                   (brand, ink, muted, red, blue)
//   | a | b |  with a second line | --- | --- |  = a simple table (first row is the header)
//   # / ## / ### at a line start = a heading (Docs-editor output); consecutive > lines = a quote block.
//   ``` fence lines are dropped (their inner lines stay as plain text) — the Docs editor emits them for code.
//   \* \_ \[ \{ \| \\ keep the character as typed.
// The text is parsed into a small tree on every render (page and PDF); nothing the author typed is passed through. The page
// HTML is built from that tree with every text node escaped, only the tags below, only class names (no style, no event
// attribute, no raw HTML), and a link only when it is https://. Anything that is not understood stays plain text: an unclosed
// marker is literal, a link that is not https:// shows its label only. The merge pills ({{customer_signature}} ...) are filled
// before parsing (src/field/proposal-sections.js fillPills, with mdEscape for the signer's typed name).

export const RICH_MAX = 8000;
export const SIZE_KEYS = ['small', 'large', 'huge'];
export const SIZES = { small: 8.5, normal: 10, large: 12.5, huge: 15 }; // PDF points
// The palette: the workspace brand colour (page: the page's own accent token; PDF: the workspace colour) and four fixed colours.
export const COLOR_KEYS = ['brand', 'ink', 'muted', 'red', 'blue'];
export const COLORS = { ink: '#17191f', muted: '#73787f', red: '#b42318', blue: '#175cd3', accent: '#0f6b5c' };
const MAX_DEPTH = 6;
const MAX_BLOCKS = 200;
const MAX_COLS = 8;
const MAX_ROWS = 60;
const ESCAPABLE = '\\*_[](){}|#';

const strip = (s) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
const blankOrSpace = (c) => c === undefined || /\s/.test(c);

// Backslash-escape every character the parser reads as markup, for text that is put into a rich section from outside it.
export const mdEscape = (s) => String(s ?? '').replace(/[\\*_[\](){}|]/g, (c) => `\\${c}`);

// An https address and nothing else: no other scheme, no credentials, no spaces or quote characters. Returns the normalized
// address or null.
export function safeHttpsUrl(u) {
  const s = String(u ?? '').trim();
  if (!/^https:\/\/[^\s<>"'`\\]{1,500}$/i.test(s)) return null;
  let url;
  try { url = new URL(s); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return null;
  return url.href;
}

// ---------- inline ----------
function closeDouble(s, from, tok) {
  for (let j = from; j < s.length; j++) {
    if (s[j] === '\\') { j++; continue; }
    if (s.startsWith(tok, j)) return j;
  }
  return -1;
}
function closeStar(s, from) {
  for (let j = from; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') { j++; continue; }
    if (c === '*') { if (s[j + 1] === '*') { j++; continue; } return j; } // a ** inside is bold, not the end
  }
  return -1;
}

export function parseInline(s, depth = 0) {
  const out = [];
  let buf = '';
  const flush = () => { if (buf) { out.push({ t: 'text', s: buf }); buf = ''; } };
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && ESCAPABLE.includes(s[i + 1])) { buf += s[i + 1]; i += 2; continue; }
    if (ch === '\n') { flush(); out.push({ t: 'br' }); i++; continue; }
    if (depth < MAX_DEPTH) {
      if (s.startsWith('**', i) || s.startsWith('__', i)) {
        const tok = s.slice(i, i + 2);
        const end = blankOrSpace(s[i + 2]) ? -1 : closeDouble(s, i + 2, tok);
        if (end > i + 2 && !blankOrSpace(s[end - 1])) {
          flush(); out.push({ t: tok === '**' ? 'b' : 'u', c: parseInline(s.slice(i + 2, end), depth + 1) }); i = end + 2; continue;
        }
      } else if (ch === '*') {
        const end = blankOrSpace(s[i + 1]) ? -1 : closeStar(s, i + 1);
        if (end > i + 1 && !blankOrSpace(s[end - 1])) {
          flush(); out.push({ t: 'i', c: parseInline(s.slice(i + 1, end), depth + 1) }); i = end + 1; continue;
        }
      } else if (ch === '[') {
        const m = /^\[([^[\]]{1,200})\]\(([^()\s]{1,500})\)/.exec(s.slice(i, i + 720));
        if (m) {
          const href = safeHttpsUrl(m[2]);
          flush();
          const c = parseInline(m[1], depth + 1);
          if (href) out.push({ t: 'a', href, c }); else out.push(...c); // not https://: the label stays, the link is dropped
          i += m[0].length; continue;
        }
      } else if (ch === '{') {
        const style = /^\{(?:(small|large|huge)|color:(brand|ink|muted|red|blue)|font:(sans|serif|mono))\}/.exec(s.slice(i, i + 18));
        if (style) {
          const [open, size, color, family] = style;
          const kind = size ? 'size' : color ? 'color' : 'font';
          const close = '{/' + (size || kind) + '}';
          const end = s.indexOf(close, i + open.length);
          if (end > i + open.length) {
            flush();
            const c = parseInline(s.slice(i + open.length, end), depth + 1);
            out.push({ t: kind, v: size || color || family, c });
            i = end + close.length; continue;
          }
        }
      }
    }
    buf += ch; i++;
  }
  flush();
  return out;
}

// ---------- blocks ----------
const UL = /^\s{0,3}[-*+]\s+(.*)$/;
const OL = /^\s{0,3}\d{1,3}[.)]\s+(.*)$/;
const startsList = (l) => UL.test(l) || OL.test(l);
const HEAD = /^\s{0,3}(#{1,3})\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const FENCE = /^\s{0,3}```/;
const startsBlock = (l) => startsList(l) || isRow(l) || HEAD.test(l) || QUOTE.test(l) || FENCE.test(l);
const isRow = (l) => /^\s*\|/.test(l);
const cellsOf = (line) => {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim()).slice(0, MAX_COLS);
};
const isSeparator = (cells) => cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c));

export function parseRich(src) {
  const lines = strip(src).slice(0, RICH_MAX).split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length && blocks.length < MAX_BLOCKS) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (FENCE.test(line)) { i++; continue; } // a code fence marker: drop the marker, keep the inner lines as text
    const hm = HEAD.exec(line);
    if (hm) { blocks.push({ t: 'h', level: hm[1].length, c: parseInline(hm[2].trim()) }); i++; continue; }
    if (QUOTE.test(line)) {
      const quoted = [];
      while (i < lines.length) { const m = QUOTE.exec(lines[i]); if (!m) break; quoted.push(m[1]); i++; }
      blocks.push({ t: 'q', c: parseInline(quoted.join('\n')) });
      continue;
    }
    const kind = UL.test(line) ? 'ul' : OL.test(line) ? 'ol' : null;
    if (kind) {
      const re = kind === 'ul' ? UL : OL; const items = [];
      while (i < lines.length) { const m = re.exec(lines[i]); if (!m) break; items.push(parseInline(m[1])); i++; }
      blocks.push({ t: kind, items });
      continue;
    }
    if (isRow(line)) {
      const rows = [];
      while (i < lines.length && isRow(lines[i])) { if (rows.length < MAX_ROWS) rows.push(cellsOf(lines[i])); i++; } // rows past the cap are dropped, not made into a second table
      const head = rows.length > 1 && isSeparator(rows[1]) ? rows[0] : null;
      const body = rows.slice(head ? 2 : 0).filter((r) => !isSeparator(r));
      const n = Math.max(head ? head.length : 0, ...body.map((r) => r.length), 1);
      const fit = (r) => Array.from({ length: n }, (_, k) => parseInline(r[k] ?? '', 1));
      blocks.push({ t: 'table', cols: n, head: head ? fit(head) : null, rows: body.map(fit) });
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) { para.push(lines[i]); i++; }
    if (!para.length) { i++; continue; } // cannot happen; keeps the loop moving whatever the input
    blocks.push({ t: 'p', c: parseInline(para.join('\n')) });
  }
  return blocks;
}

// ---------- page HTML ----------
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function inlineHtml(nodes) {
  return nodes.map((n) => {
    switch (n.t) {
      case 'text': return esc(n.s);
      case 'br': return '<br>';
      case 'b': return `<strong>${inlineHtml(n.c)}</strong>`;
      case 'i': return `<em>${inlineHtml(n.c)}</em>`;
      case 'u': return `<u>${inlineHtml(n.c)}</u>`;
      case 'size': return `<span class="rt-s-${n.v}">${inlineHtml(n.c)}</span>`;
      case 'font': return `<span class="rt-f-${n.v}">${inlineHtml(n.c)}</span>`;
      case 'color': return `<span class="rt-c-${n.v}">${inlineHtml(n.c)}</span>`;
      case 'a': return `<a href="${esc(n.href)}" target="_blank" rel="noopener noreferrer nofollow">${inlineHtml(n.c)}</a>`;
      default: return '';
    }
  }).join('');
}
const cell = (tag, c) => `<${tag}>${inlineHtml(c)}</${tag}>`;
export function richToHtml(src) {
  const html = parseRich(src).map((b) => {
    if (b.t === 'p') return `<p>${inlineHtml(b.c)}</p>`;
    if (b.t === 'h') return `<h${b.level + 1} class="rt-h rt-h${b.level}">${inlineHtml(b.c)}</h${b.level + 1}>`;
    if (b.t === 'q') return `<blockquote class="rt-q">${inlineHtml(b.c)}</blockquote>`;
    if (b.t === 'ul' || b.t === 'ol') return `<${b.t}>${b.items.map((it) => `<li>${inlineHtml(it)}</li>`).join('')}</${b.t}>`;
    if (b.t === 'table') {
      return `<table class="rt-table">${b.head ? `<thead><tr>${b.head.map((c) => cell('th', c)).join('')}</tr></thead>` : ''}<tbody>${b.rows.map((r) => `<tr>${r.map((c) => cell('td', c)).join('')}</tr>`).join('')}</tbody></table>`;
    }
    return '';
  }).join('');
  return `<div class="rt">${html}</div>`;
}
// The sections of a proposal view with the page HTML added to every visible rich text section. A section that is not rich is untouched.
export function withRichHtml(sections) {
  if (!Array.isArray(sections)) return sections;
  return sections.map((s) => (s && s.type === 'text' && s.format === 'rich' && s.content ? { ...s, html: richToHtml(s.content) } : s));
}
