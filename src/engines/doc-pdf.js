// Server-made PDF of any view document (src/engines/view-doc.js): a stored report, a tool page, a shared snapshot.
// Same library and approach as the Site Audit PDF (audit-pdf.js): @cantoo/pdf-lib, Helvetica only, every string passes
// through clean() because WinAnsi cannot encode most symbols. No headless browser, no network (a white-label logo is
// not fetched; the brand name and colour are used). Pure: the document in, a Buffer out.
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { clean, wrap } from './audit-pdf.js';
import { embedPngSafe, isPngBytes, PNG_GUARD_MAX_PIXELS } from '../util/png-guard.js';

const W = 612; const H = 792; const M = 44;
const INK = rgb(0.12, 0.13, 0.15); const MUTED = rgb(0.42, 0.45, 0.5); const LINE = rgb(0.85, 0.86, 0.88); const BAND = rgb(0.94, 0.95, 0.96);
const DEFAULT_ACCENT = rgb(0.06, 0.42, 0.36);
export const PDF_ROWS = 60;
const PDF_COLS = 9;
// Series colours (accent first), distinguishable on paper and in greyscale by their order in the legend.
const SERIES = [rgb(0.06, 0.42, 0.36), rgb(0.85, 0.46, 0.07), rgb(0.2, 0.37, 0.75), rgb(0.62, 0.22, 0.55)];

function accentOf(brand) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(brand?.color || ''));
  return m ? rgb(parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255) : DEFAULT_ACCENT;
}

const plainFmt = (v, kind) => {
  if (typeof v !== 'number') return String(v);
  if (kind === 'pct') return `${v.toFixed(1)}%`;
  if (kind === 'usd') return `$${v.toFixed(2)}`;
  return Number.isInteger(v) ? v.toLocaleString('en-US') : String(Math.round(v * 100) / 100);
};

export async function docPdf(doc, { fmt = plainFmt, shared = false, rowCap = PDF_ROWS } = {}) {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  const brandName = doc.brand?.name || 'RankHub';
  pdf.setProducer('RankHub'); pdf.setCreator(clean(brandName)); pdf.setTitle(clean(doc.title));
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const accent = accentOf(doc.brand);
  const pages = [];
  let page; let y;
  const add = () => { page = pdf.addPage([W, H]); pages.push(page); y = H - M; };
  add();
  const room = (need) => { if (y - need < M + 22) { add(); return true; } return false; };
  const text = (t, { size = 10, f = font, color = INK, x = M, maxW = W - 2 * M, lead = 1.35, after = 0 } = {}) => {
    for (const line of wrap(f, t, size, maxW)) { room(size * lead); page.drawText(line, { x, y: y - size, size, font: f, color }); y -= size * lead; }
    y -= after;
  };
  const rule = (color = LINE, thickness = 0.6) => { room(8); page.drawLine({ start: { x: M, y: y - 3 }, end: { x: W - M, y: y - 3 }, thickness, color }); y -= 10; };
  const show = (v, kind) => (v == null || v === '' ? '-' : clean(typeof v === 'number' ? fmt(v, kind) : v));

  // ---- header ----
  text(brandName, { size: 9, f: bold, color: accent });
  text(doc.title, { size: 21, f: bold, after: 2 });
  if (doc.subtitle) text(doc.subtitle, { size: 11, color: MUTED });
  text(`Generated ${String(doc.generatedAt || '').slice(0, 16).replace('T', ' ')} UTC${doc.brand ? '' : ' - prepared with RankHub'}`, { size: 8.5, color: MUTED });
  if (doc.period) text(doc.period, { size: 8.5, color: MUTED });
  y -= 2; rule(accent, 1.6); y -= 2;

  const drawTable = (t) => {
    const cols = t.columns.slice(0, PDF_COLS);
    if (!cols.length) return;
    const rows = t.rows.slice(0, rowCap);
    const size = 7.5; const lead = 1.28; const pad = 3;
    const weight = cols.map((c) => Math.max(6, Math.min(34, Math.max(clean(c.label).length, ...rows.slice(0, 25).map((r) => show(r[c.key], c.kind).length)))));
    const sum = weight.reduce((a, b) => a + b, 0);
    const total = W - 2 * M;
    const widths = weight.map((w) => (total * w) / sum);
    const xs = widths.map((_, i) => M + widths.slice(0, i).reduce((a, b) => a + b, 0));
    const header = () => {
      const lines = cols.map((c, i) => wrap(bold, c.label, size, widths[i] - 2 * pad).slice(0, 2));
      const h = Math.max(...lines.map((l) => l.length || 1)) * size * lead + 5;
      room(h + size * lead * 2);
      page.drawRectangle({ x: M, y: y - h, width: total, height: h, color: BAND });
      cols.forEach((c, i) => lines[i].forEach((ln, li) => {
        const tx = c.align === 'right' ? xs[i] + widths[i] - pad - bold.widthOfTextAtSize(ln, size) : xs[i] + pad;
        page.drawText(ln, { x: tx, y: y - 3 - size - li * size * lead, size, font: bold, color: MUTED });
      }));
      y -= h;
    };
    text(t.title, { size: 10, f: bold, after: 2 });
    header();
    if (!rows.length) text(t.note || 'No rows.', { size: 8, color: MUTED, after: 3 });
    for (const r of rows) {
      const cells = cols.map((c, i) => wrap(font, show(r[c.key], c.kind), size, widths[i] - 2 * pad).slice(0, 3));
      const h = Math.max(...cells.map((l) => l.length || 1)) * size * lead + 4;
      if (room(h)) header();
      cols.forEach((c, i) => cells[i].forEach((ln, li) => {
        const tx = c.align === 'right' ? xs[i] + widths[i] - pad - font.widthOfTextAtSize(ln, size) : xs[i] + pad;
        page.drawText(ln, { x: tx, y: y - 2 - size - li * size * lead, size, font, color: INK });
      }));
      y -= h;
      page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.3, color: LINE });
    }
    const shown = rows.length;
    const total2 = Math.max(t.total || 0, t.rows.length);
    if (total2 > shown) text(`Showing ${shown} of ${total2} rows. The CSV and Excel exports hold the stored rows.`, { size: 7.5, color: MUTED });
    else if (t.note) text(t.note, { size: 7.5, color: MUTED });
    y -= 6;
  };

  // ---- charts (lane S5): bar and line charts from view-model series, drawn with pdf-lib shapes, no images ----
  const niceMax = (v) => {
    if (!(v > 0)) return 1;
    const e = 10 ** Math.floor(Math.log10(v)); const f = v / e;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * e;
  };
  const tick = (v, span) => (Math.abs(v) >= 1000 ? `${Math.round(v / 100) / 10}k` : String(span >= 10 ? Math.round(v) : Math.round(v * 100) / 100));
  const drawChart = (c) => {
    const ph = 118; const left = 38; const plotW = W - 2 * M - left; const legendH = c.datasets.length > 1 ? 11 : 0;
    room(ph + 40 + legendH);
    text(c.title || 'Chart', { size: 9.5, f: bold, after: 1 });
    if (legendH) {
      let lx = M;
      c.datasets.forEach((d, i) => {
        const lbl = clean(d.label || `Series ${i + 1}`).slice(0, 28);
        page.drawRectangle({ x: lx, y: y - 8, width: 6, height: 6, color: SERIES[i % SERIES.length] });
        page.drawText(lbl, { x: lx + 9, y: y - 8, size: 7, font, color: MUTED });
        lx += 9 + font.widthOfTextAtSize(lbl, 7) + 12;
      });
      y -= legendH;
    }
    const top = y - 4; const base = top - ph;
    const vals = c.datasets.flatMap((d) => d.data).filter((v) => v != null);
    let lo = c.type === 'bar' ? Math.min(0, ...vals) : Math.min(...vals);
    let hi = c.type === 'bar' ? Math.max(0, ...vals) : Math.max(...vals);
    if (c.type === 'bar') hi = hi > 0 ? niceMax(hi) : hi; else { const pad = (hi - lo) * 0.08 || Math.abs(hi) * 0.08 || 1; lo -= pad; hi += pad; }
    if (hi === lo) hi = lo + 1;
    const ys = (v) => base + ((v - lo) / (hi - lo)) * ph;
    for (let g = 0; g <= 3; g++) {
      const v = lo + ((hi - lo) * g) / 3; const gy = ys(v);
      page.drawLine({ start: { x: M + left, y: gy }, end: { x: W - M, y: gy }, thickness: 0.3, color: LINE });
      const t = tick(v, hi - lo); page.drawText(t, { x: M + left - 4 - font.widthOfTextAtSize(t, 6.5), y: gy - 2.3, size: 6.5, font, color: MUTED });
    }
    if (lo < 0 && hi > 0) page.drawLine({ start: { x: M + left, y: ys(0) }, end: { x: W - M, y: ys(0) }, thickness: 0.7, color: MUTED });
    const n = c.labels.length; const step = plotW / n;
    const zero = ys(Math.max(lo, Math.min(0, hi)));
    if (c.type === 'bar') {
      const k = c.datasets.length; const bw = Math.max(1, Math.min(28, (step * 0.78) / k));
      c.datasets.forEach((d, si) => d.data.forEach((v, i) => {
        if (v == null) return;
        const x0 = M + left + i * step + (step - bw * k) / 2 + si * bw; const yv = ys(v);
        page.drawRectangle({ x: x0, y: Math.min(zero, yv), width: Math.max(0.8, bw - (k > 1 ? 0.6 : 0.4)), height: Math.max(0.4, Math.abs(yv - zero)), color: SERIES[si % SERIES.length] });
      }));
    } else {
      c.datasets.forEach((d, si) => {
        const col = SERIES[si % SERIES.length]; let prev = null;
        d.data.forEach((v, i) => {
          if (v == null) { prev = null; return; }
          const pt = { x: M + left + i * step + step / 2, y: ys(v) };
          if (prev) page.drawLine({ start: prev, end: pt, thickness: 1.3, color: col });
          if (n <= 31) page.drawCircle({ x: pt.x, y: pt.y, size: 1.6, color: col });
          prev = pt;
        });
      });
    }
    const every = Math.max(1, Math.ceil(n / 6));
    c.labels.forEach((l, i) => {
      if (i % every !== 0 && i !== n - 1) return;
      const t = clean(l).slice(0, 12); const tw = font.widthOfTextAtSize(t, 6.5);
      const cx = M + left + i * step + step / 2;
      page.drawText(t, { x: Math.max(M + left - 10, Math.min(W - M - tw, cx - tw / 2)), y: base - 10, size: 6.5, font, color: MUTED });
    });
    y = base - 16;
    if (c.note) text(c.note, { size: 7, color: MUTED });
    y -= 4;
  };

  // ---- image groups: small thumbnails in a 3-across grid, caption under each.
  // An image that cannot be embedded (corrupt, unsupported) is skipped, never fatal.
  const drawImages = async (g) => {
    const embedded = [];
    for (const im of (g.images || []).slice(0, 12)) {
      if (!im?.bytes?.length) continue;
      try {
        const img = isPngBytes(im.bytes) ? await embedPngSafe(pdf, im.bytes, { maxPixels: PNG_GUARD_MAX_PIXELS }) : await pdf.embedJpg(im.bytes);
        embedded.push({ img, caption: im.caption || '' });
      } catch { /* skip the unreadable image */ }
    }
    if (!embedded.length) return;
    if (g.title) text(g.title, { size: 10, f: bold, after: 2 });
    const per = 3; const gap = 8; const cellW = (W - 2 * M - gap * (per - 1)) / per; const maxH = 118;
    for (let i = 0; i < embedded.length; i += per) {
      const rowImgs = embedded.slice(i, i + per);
      const dims = rowImgs.map(({ img }) => img.scaleToFit(cellW, maxH));
      const rowH = Math.max(...dims.map((d) => d.height)) + 13;
      room(rowH + 4);
      rowImgs.forEach(({ img, caption }, j) => {
        const x = M + j * (cellW + gap);
        const d = dims[j];
        page.drawImage(img, { x, y: y - d.height, width: d.width, height: d.height });
        if (caption) page.drawText(clean(caption).slice(0, 44), { x, y: y - d.height - 9.5, size: 6.8, font, color: MUTED });
      });
      y -= rowH;
    }
    y -= 2;
  };

  // ---- sections ----
  for (const s of doc.sections) {
    room(60);
    if (s.crumb) text(s.crumb.toUpperCase(), { size: 7.5, color: MUTED });
    text(s.title, { size: 14, f: bold, after: 3 });
    if (s.state) text(`${s.state === 'needs' ? 'Needs a connection' : s.state === 'empty' ? 'Nothing to show yet' : s.state === 'collecting' ? 'Collecting' : 'Could not load'}. ${s.message || ''}`, { size: 9, color: MUTED, after: 4 });
    const per = 4; const bw = (W - 2 * M) / per;
    for (let i = 0; i < s.kpis.length; i += per) {
      room(40);
      s.kpis.slice(i, i + per).forEach((k, j) => {
        const x = M + j * bw;
        page.drawText(clean(k.label).slice(0, 26), { x, y: y - 8, size: 7, font, color: MUTED });
        page.drawText(show(k.value).slice(0, 18), { x, y: y - 24, size: 15, font: bold, color: INK });
        if (k.sub) page.drawText(clean(k.sub).slice(0, 34), { x, y: y - 34, size: 6.8, font, color: MUTED });
      });
      y -= 42;
    }
    for (const c of s.charts || []) drawChart(c);
    for (const t of s.tables) drawTable(t);
    for (const g of s.imageGroups || []) await drawImages(g);
    if (s.source) text(`Source: ${s.source.name || 'not fetched'}${s.source.fetchedAt ? ` - fetched ${String(s.source.fetchedAt).slice(0, 16).replace('T', ' ')} UTC${s.source.cached ? ' (cache)' : ''}` : ''}`, { size: 7.5, color: MUTED });
    if (s.computed) text(`How this is computed: ${s.computed}`, { size: 7.5, color: MUTED });
    y -= 4; rule();
  }
  if (!doc.sections.length) text('This report has no sections.', { size: 10, color: MUTED });

  const stamp = clean(`${brandName} - ${doc.title} - generated ${String(doc.generatedAt || '').slice(0, 10)}${shared ? ' - shared read-only copy' : ''}`);
  pages.forEach((p, i) => {
    p.drawText(stamp.slice(0, 110), { x: M, y: 24, size: 7.5, font, color: MUTED });
    p.drawText(`Page ${i + 1} of ${pages.length}`, { x: W - M - 50, y: 24, size: 7.5, font, color: MUTED });
  });
  return Buffer.from(await pdf.save());
}
