// src/field/rich-pdf.js — Roofr L3 (RX-w3-24): draws the safe rich text of src/field/rich-text.js into the proposal PDF.
// Bold, italic and bold italic use the standard Helvetica faces (no font file is added to the document), underline is a drawn
// line, size and colour come from the presets, a list item has its marker and a hanging indent, a table is a ruled grid, and a
// link is its label followed by the address in brackets (a PDF made here carries no clickable link). Pure drawing on a Flow
// (src/field/pdf.js): it adds pages through f.need() like f.text() does and never throws on text it cannot place.
import { StandardFonts, rgb } from '@cantoo/pdf-lib';
import { parseRich, SIZES, COLORS } from './rich-text.js';

// The two faces Flow does not already hold. Embedded only when a proposal has rich text, so every other PDF stays byte for byte as it was.
export async function richFonts(ctx, sections = []) {
  const fonts = {
    reg: ctx.font, bold: ctx.bold,
    italic: await ctx.doc.embedFont(StandardFonts.HelveticaOblique),
    boldItalic: await ctx.doc.embedFont(StandardFonts.HelveticaBoldOblique),
  };
  const families = {
    serif: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
    mono: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
  };
  for (const [family, names] of Object.entries(families)) {
    if (!sections.some(section => section.format === 'rich' && section.content?.includes('{font:' + family + '}'))) continue;
    const [reg, bold, italic, boldItalic] = await Promise.all(names.map(name => ctx.doc.embedFont(name)));
    fonts[family] = { reg, bold, italic, boldItalic };
  }
  return fonts;
}
const hex = (h) => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);

// Inline tree -> flat runs [{ s, b, i, u, size, color, br }].
export function runsOf(nodes, st = {}, out = []) {
  for (const n of nodes || []) {
    if (n.t === 'text') out.push({ ...st, s: n.s });
    else if (n.t === 'br') out.push({ br: true });
    else if (n.t === 'b') runsOf(n.c, { ...st, b: true }, out);
    else if (n.t === 'i') runsOf(n.c, { ...st, i: true }, out);
    else if (n.t === 'u') runsOf(n.c, { ...st, u: true }, out);
    else if (n.t === 'size') runsOf(n.c, { ...st, size: SIZES[n.v] || SIZES.normal }, out);
    else if (n.t === 'font') runsOf(n.c, { ...st, family: n.v }, out);
    else if (n.t === 'color') runsOf(n.c, { ...st, color: n.v }, out);
    else if (n.t === 'a') {
      const start = out.length;
      runsOf(n.c, { ...st, u: true }, out);
      const label = out.slice(start).map((r) => r.s || '').join('');
      if (label.trim() !== n.href) out.push({ ...st, s: ` (${n.href})`, color: st.color || 'muted' }); // links as text + address
    }
  }
  return out;
}

export function drawRich(f, blocks, o) {
  const { fonts, clean, M, W, brand = null } = o;
  const base = SIZES.normal;
  const faceOf = (r) => {
    const faces = fonts[r.family] || fonts;
    return r.b && r.i ? faces.boldItalic : r.b ? faces.bold : r.i ? faces.italic : faces.reg;
  };
  const colorOf = (r) => (!r.color ? o.ink : r.color === 'brand' ? (brand || hex(COLORS.accent)) : hex(COLORS[r.color] || COLORS.ink));
  const widthOf = (str, r) => faceOf(r).widthOfTextAtSize(clean(str), r.size || base);

  // Wrap runs into lines of segments { s, r (style), w }; a line also knows its tallest size.
  const layout = (runs, width) => {
    const lines = []; let cur = { segs: [], w: 0 };
    const push = () => { lines.push(cur); cur = { segs: [], w: 0 }; };
    const add = (str, r) => {
      const last = cur.segs[cur.segs.length - 1];
      const w = widthOf(str, r);
      if (last && last.r.b === r.b && last.r.i === r.i && last.r.u === r.u && last.r.size === r.size && last.r.color === r.color && last.r.family === r.family) { last.s += str; last.w += w; } else cur.segs.push({ s: str, r, w });
      cur.w += w;
    };
    for (const r of runs) {
      if (r.br) { push(); continue; }
      for (const tok of String(r.s || '').match(/\s+|\S+/g) || []) {
        if (/^\s/.test(tok)) { if (cur.w > 0) { const sp = widthOf(' ', r); if (cur.w + sp <= width) add(' ', r); } continue; } // a space is never the first thing on a line
        let word = tok;
        while (word) {
          const w = widthOf(word, r);
          if (cur.w + w <= width) { add(word, r); word = ''; break; }
          if (cur.w > 0) { push(); continue; } // does not fit after what is there: next line
          let k = word.length; // wider than a whole line: cut it
          while (k > 1 && widthOf(word.slice(0, k), r) > width) k--;
          add(word.slice(0, k), r); push(); word = word.slice(k);
        }
      }
    }
    if (cur.segs.length || !lines.length) lines.push(cur);
    return lines;
  };
  const heightOf = (line) => Math.max(base, ...line.segs.map((g) => g.r.size || base)) + 3;
  const drawLine = (page, line, x, yTop) => {
    const size = Math.max(base, ...line.segs.map((g) => g.r.size || base));
    let cx = x;
    for (const g of line.segs) {
      const gs = g.r.size || base; const col = colorOf(g.r); const txt = clean(g.s);
      if (txt.trim()) page.drawText(txt, { x: cx, y: yTop - size, size: gs, font: faceOf(g.r), color: col });
      if (g.r.u && txt.trim()) page.drawLine({ start: { x: cx, y: yTop - size - 1.5 }, end: { x: cx + g.w, y: yTop - size - 1.5 }, thickness: 0.5, color: col });
      cx += g.w;
    }
  };
  // A run of lines at x, width wide, with an optional marker at the first line; moves the flow down.
  const flowLines = (runs, x, width, marker = '') => {
    const lines = layout(runs, width);
    lines.forEach((line, k) => {
      const h = heightOf(line);
      f.need(h);
      if (k === 0 && marker) f.page.drawText(clean(marker), { x: x - 14, y: f.y - base, size: base, font: fonts.reg, color: o.ink });
      drawLine(f.page, line, x, f.y);
      f.y -= h;
    });
  };
  const tableFor = (b) => {
    const n = b.cols; const cw = W / n; const pad = 4;
    const rows = [...(b.head ? [{ cells: b.head, head: true }] : []), ...b.rows.map((cells) => ({ cells, head: false }))];
    for (const row of rows) {
      const laid = row.cells.map((c) => layout(runsOf(c, row.head ? { b: true } : {}), cw - 2 * pad).slice(0, 30));
      const h = Math.max(...laid.map((ls) => ls.reduce((a, l) => a + heightOf(l), 0))) + 2 * pad - 3;
      f.need(h);
      const top = f.y;
      if (row.head) f.page.drawRectangle({ x: M, y: top - h, width: W, height: h, color: o.soft });
      laid.forEach((ls, k) => { let y = top - pad + 1; for (const l of ls) { drawLine(f.page, l, M + k * cw + pad, y); y -= heightOf(l); } });
      f.page.drawLine({ start: { x: M, y: top - h }, end: { x: M + W, y: top - h }, thickness: 0.4, color: o.line });
      f.y = top - h;
    }
    f.page.drawLine({ start: { x: M, y: f.y }, end: { x: M + W, y: f.y }, thickness: 0.4, color: o.line });
  };

  for (const b of blocks) {
    if (b.t === 'p') flowLines(runsOf(b.c), M, W);
    else if (b.t === 'h') flowLines(runsOf(b.c, { b: true, size: b.level === 1 ? SIZES.huge : SIZES.large }), M, W);
    else if (b.t === 'q') flowLines(runsOf(b.c, { i: true }), M + 16, W - 16);
    else if (b.t === 'ul' || b.t === 'ol') b.items.forEach((it, k) => flowLines(runsOf(it), M + 16, W - 16, b.t === 'ul' ? '•' : `${k + 1}.`));
    else if (b.t === 'table') tableFor(b);
    f.y -= 4;
  }
}
