import { fileURLToPath } from 'node:url';
// src/field/pdf.js — the roof measure report, drawn server-side with @cantoo/pdf-lib (maintained pdf-lib fork) from the same facet/edge/totals JSON the map uses
// (spec Stage A "Report PDF"; contracts §2 "PDF"). Since r12 BQ-26: a cover (logo, address, date, aerial), then the diagram
// (facets numbered, pitch labels, edges by dash pattern so it reads in black and white) + legend, one facet summary table, the
// totals page (totals, area by pitch, edge table, waste table with its formula) and a material estimate page. Every page:
// footer "Imagery: KyFromAbove · <date>". Output is
// deterministic (fixed dates) so a proposal can hash the report it attaches. Only WinAnsi characters are used in text.
import { planOf, coverOf, withPills, signersFrom, keptPages, pdfSlots } from './proposal-sections.js'; // Roofr lane H: section order / visibility and the cover layout
import { PDFDocument, StandardFonts, rgb, degrees } from '@cantoo/pdf-lib';
import { SOURCES } from './imagery-sources.js';
import { MEASURE_KEYS, EDGE_TYPES, openRing, enuFeet, centroid, areaLines } from './geometry.js';
import { diagramEdgeLabels } from './pdf-labels.js';
import { money, businessTime } from './store.js';
import { offerNotes, FINANCING_NOTE } from './line-edits.js'; // 2026-11-13: trip fee credit and priority scheduling lines under the options
import { embedPngSafe, SMALL_PNG_PIXELS } from '../util/png-guard.js'; // r13 v3: PNG decompression-bomb gate
import { parseRich } from './rich-text.js'; // Roofr L3 (RX-w3-24): safe rich text sections
import { drawRich, richFonts } from './rich-pdf.js';
import { signatureCaption } from './rep-signature.js'; // RX-w3-39: the same "Name, Company" line as the page and the settings preview

export const PAGE_W = 612, PAGE_H = 792, MARGIN = 36;
export const EDGE_DASH = { eave: null, ridge: null, hip: [6, 3], valley: [2, 2], rake: [8, 2, 2, 2], step: [1, 2], wall: [4, 4], transition: [10, 4], parapet: [3, 1, 1, 1], curb: [2, 5] };
export const EDGE_WIDTH = { eave: 1.6, ridge: 2.6, hip: 1.4, valley: 1.4, rake: 1.4, step: 1, wall: 1, transition: 1, parapet: 1, curb: 1 };
export const EDGE_LABEL = { eave: 'Eave', rake: 'Rake', ridge: 'Ridge', hip: 'Hip', valley: 'Valley', step: 'Step flashing', wall: 'Wall flashing', transition: 'Transition', parapet: 'Parapet wall', curb: 'Curb flashing' };
export const TOTAL_LABEL = { area_sqft: 'Roof area (sq ft)', squares: 'Squares', eave_ft: 'Eave (ft)', rake_ft: 'Rake (ft)', ridge_ft: 'Ridge (ft)', hip_ft: 'Hip (ft)', valley_ft: 'Valley (ft)', step_ft: 'Step flashing (ft)', wall_ft: 'Wall flashing (ft)', transition_ft: 'Transition (ft)', parapet_ft: 'Parapet (ft)',
  curb_ft: 'Curb flashing (ft)', area_pitched_sqft: 'Pitched roof area (sq ft)', area_flat_sqft: 'Flat roof area (sq ft)', squares_pitched: 'Pitched roof area (squares)', squares_flat: 'Flat roof area (squares)' };
// Decimals per total: squares 2, square feet 0, lengths 1.
export const totalDp = k => (/^squares/.test(k) ? 2 : /^area_/.test(k) ? 0 : 1);
export const WASTE_FORMULA = 'Recommended waste = clamp(5 + 0.6 × (hip + valley) ÷ eave × 10, 8, 22) %  — more hips and valleys per foot of eave mean more cuts.';
export const imageryLine = (date, imageryId = null) => { const src = Object.values(SOURCES).find(s => s.id === imageryId) || SOURCES.ky; return `${src.attribution} · ${date || src.vintage}`; };
const BLACK = rgb(0, 0, 0), GREY = rgb(0.45, 0.45, 0.45), FILL = rgb(0.93, 0.93, 0.93);
const fmt = (n, d = 2) => (n == null || n === '' || Number.isNaN(Number(n)) ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));

// r12 BQ-26 (2026-10-06): the report is cover · diagram · facet summary · totals · material estimate (2026-12-16: the summary replaced one page per facet).
// opts.branding = settings.branding() (logo + colour, BUG-026), opts.aerial = a JPEG snapshot of the imagery (when the
// measure page stored one), opts.materials = measure.materialEstimate() (squares with waste, lengths, drip edge, starter,
// underlayment rolls, and the project's catalog quantities). Still deterministic: fixed PDF dates, and the cover date is
// the measure's own updated_at (or "not recorded"), never the clock.
// r13 (Roofr #23, #22): opts.structures = measure.structureTotals() adds a "Per structure" page when the facets are on two
// or more buildings; a measure traced on an uploaded image (measure.image_scale) says "Self-measured, scaled image" in
// every footer and on the cover instead of crediting KyFromAbove.
// Roofr lane 4: the pages a report can hold, in order, and which of them a proposal may leave out. `pages` (a list of these keys)
// draws only those pages; null draws every standard page, plus the ventilation page when `ventilation` (src/field/ventilation.js)
// is passed. A key the report cannot fill (structures on a one-building roof) is skipped quietly.
export const REPORT_PAGES = ['cover', 'diagram', 'facets', 'totals', 'structures', 'materials', 'ventilation'];
export const REPORT_PAGE_LABEL = { cover: 'Cover', diagram: 'Roof diagram', facets: 'Facet summary (one table)', totals: 'Totals, edges and waste', structures: 'Per structure (two or more buildings)', materials: 'Material estimate', ventilation: 'Attic ventilation' };
export const IMPORT_LABEL = { import_gaf: 'GAF QuickMeasure', import_eagleview: 'EagleView', import_hover: 'HOVER' };
export const isImportSource = (src) => Object.prototype.hasOwnProperty.call(IMPORT_LABEL, src);
const importedLine = (m) => `Imported from a ${IMPORT_LABEL[m.source]} report - the figures are the vendor's, not measured here - not KyFromAbove imagery`;
export async function measureReportPdf(measure, { business = {}, imageryDate = measure.imagery_date || null, branding = null, aerial = null, materials = null, structures = null, pages: want = null, ventilation = null } = {}) {
  const doc = await PDFDocument.create();
  doc.setCreationDate(new Date(0)); doc.setModificationDate(new Date(0));
  doc.setProducer('RankHub'); doc.setCreator('RankHub Field'); doc.setTitle(`Roof measure ${measure.id}`);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ctx = { font, bold, m: measure, business, imageryDate, brand: brandOf(branding), doc };
  const pages = [];
  const add = () => { const p = doc.addPage([PAGE_W, PAGE_H]); pages.push(p); return p; };
  const has = (k) => (Array.isArray(want) ? want.includes(k) : k !== 'ventilation' || !!ventilation);
  if (has('cover')) await coverPage(ctx, add(), aerial);
  if (has('diagram')) diagram(ctx, add());
  if (has('facets')) facetsSummary(ctx, add);
  if (has('totals')) tables(ctx, add());
  if (has('structures') && Array.isArray(structures) && structures.length > 1) structuresPage(ctx, add(), structures); // r13 Roofr #23
  if (has('materials')) materialsPage(ctx, add(), materials);
  if (has('ventilation')) ventilationPage(ctx, add(), ventilation);
  if (!pages.length) throw new Error('A report needs at least one page');
  pages.forEach((p, i) => frame(ctx, p, i + 1, pages.length));
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

// Helvetica is a WinAnsi font: pdf-lib throws on any other character (a job code "Nguyễn", a workspace "Roofing ✓"), which would
// fail finalize and every later GET .pdf. Fold accents (NFD, drop combining marks), then anything WinAnsi lacks becomes '?'.
const WIN_EXTRA = new Set([...'€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ']);
export function winAnsi(s) {
  return [...String(s ?? '').normalize('NFD').replace(/\p{M}+/gu, '')].map(ch => {
    const c = ch.codePointAt(0);
    return (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || WIN_EXTRA.has(ch) ? ch : (c === 0x0a || c === 0x09 ? ' ' : '?');
  }).join('');
}
const widthOf = (font, s, size) => font.widthOfTextAtSize(winAnsi(s), size);
function text(page, s, x, y, { size = 9, font, color = BLACK } = {}) { page.drawText(winAnsi(s), { x, y, size, font, color }); }
const line = (page, x1, y1, x2, y2, { thickness = 1, color = BLACK, dash = null } = {}) => page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness, color, ...(dash ? { dashArray: dash } : {}) });

function frame(ctx, page, n, of = 2) {
  const { m, font, bold, business } = ctx;
  text(page, `Roof measure #${m.id}`, MARGIN, PAGE_H - MARGIN - 14, { size: 16, font: bold });
  const kind = isImportSource(m.source) ? `imported · ${IMPORT_LABEL[m.source]}` : m.source === 'manual' ? 'typed totals' : m.source === 'draw+lidar' ? 'drawn · LiDAR pitch' : m.source === 'auto' ? 'measured from LiDAR (pin)' : 'drawn';
  text(page, [business.name, m.job?.job_code ? `Job ${m.job.job_code}` : null, kind, m.status].filter(Boolean).join(' · '), MARGIN, PAGE_H - MARGIN - 28, { size: 9, font, color: GREY });
  if (ctx.brand?.color) page.drawRectangle({ x: MARGIN, y: PAGE_H - MARGIN - 36, width: PAGE_W - 2 * MARGIN, height: 2, color: ctx.brand.color });
  line(page, MARGIN, MARGIN + 18, PAGE_W - MARGIN, MARGIN + 18, { thickness: 0.5, color: GREY });
  text(page, isImportSource(m.source) ? importedLine(m) : m.image_scale ? scaledLine(m.image_scale) : imageryLine(ctx.imageryDate, m.imagery_id), MARGIN, MARGIN + 6, { size: 8, font, color: GREY });
  const right = `Measure #${m.id} · page ${n} of ${of} · RankHub Field`;
  text(page, right, PAGE_W - MARGIN - widthOf(font, right, 8), MARGIN + 6, { size: 8, font, color: GREY });
}

// ---- r12 BQ-26 pages: cover, one per facet, material estimate ----
const dayOf = (v) => { if (!v) return null; const d = v instanceof Date ? v : new Date(String(v).replace(' ', 'T')); return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10); };
const pair = (page, ctx, k, v, y) => { text(page, k, MARGIN, y, { size: 10, font: ctx.font, color: GREY }); text(page, v, MARGIN + 170, y, { size: 10, font: ctx.bold }); };
async function coverPage(ctx, page, aerial) {
  const { m, font, bold, brand, doc, business } = ctx;
  let y = PAGE_H - MARGIN - 60;
  if (brand.logo) {
    try {
      const img = brand.logo.mime === 'png' ? await embedPngSafe(doc, brand.logo.bytes, { maxPixels: SMALL_PNG_PIXELS }) : await doc.embedJpg(brand.logo.bytes);
      const s = img.scale(Math.min(200 / img.width, 70 / img.height, 1));
      page.drawImage(img, { x: MARGIN, y: y - s.height, width: s.width, height: s.height }); y -= s.height + 14;
    } catch { /* a logo the PDF library cannot read never blocks the report */ }
  }
  text(page, 'Roof measurement report', MARGIN, y - 22, { size: 24, font: bold, color: brand.color || BLACK }); y -= 40;
  if (business.name) { text(page, business.name, MARGIN, y - 12, { size: 12, font: bold }); y -= 18; }
  text(page, m.job?.address || 'No address on the job', MARGIN, y - 12, { size: 12, font }); y -= 18;
  text(page, [m.job?.job_code ? `Job ${m.job.job_code}` : null, `Measure #${m.id}`, `Date ${dayOf(m.updated_at || m.created_at) || 'not recorded'}`].filter(Boolean).join('  ·  '), MARGIN, y - 10, { size: 10, font, color: GREY }); y -= 30;
  const t = m.totals || {};
  for (const [k, v] of [['Roof area', `${fmt(t.area_sqft, 0)} sq ft`], ['Squares', fmt(t.squares, 2)], ['Predominant pitch', t.predominant_pitch || '—'], ['Facets', String((m.facets || []).length)], ['Recommended waste', m.waste_pct_recommended == null ? '—' : `${fmt(m.waste_pct_recommended, 0)} %`]]) { pair(page, ctx, k, v, y); y -= 15; }
  y -= 12;
  const boxW = PAGE_W - 2 * MARGIN, boxH = Math.min(y - MARGIN - 50, 380);
  if (aerial && boxH > 80) {
    try {
      const img = await doc.embedJpg(aerial);
      const s = img.scale(Math.min(boxW / img.width, boxH / img.height));
      page.drawImage(img, { x: MARGIN + (boxW - s.width) / 2, y: y - s.height, width: s.width, height: s.height });
      text(page, 'Aerial: the imagery under the drawing when the measure was saved.', MARGIN, y - s.height - 12, { size: 8, font, color: GREY });
      return;
    } catch { /* an unreadable snapshot is left out */ }
  }
  text(page, isImportSource(m.source) ? `Imported measure: no aerial. ${importedLine(m)}.` : m.image_scale ? `${SCALED} (traced by hand on an uploaded plan or aerial; ${scaleText(m.image_scale)}).` : m.source === 'manual' ? 'Typed totals: no aerial for this measure.' : 'No aerial snapshot stored for this measure (the measure page stores one when it saves).', MARGIN, y - 10, { size: 9, font, color: GREY });
}
// ---- r13-sales (measure pages only) ----
const SCALED = 'Self-measured, scaled image';
const scaleText = (sc) => (sc && sc.ref_len ? `scale ${sc.ref_len} ${sc.ref_unit || 'ft'} over ${fmt(sc.ref_px, 1)} px` : 'scale not set yet');
const scaledLine = (sc) => `${SCALED} · ${scaleText(sc)} · not KyFromAbove imagery`;
function structuresPage(ctx, page, structures) {
  const { font, bold } = ctx;
  let y = PAGE_H - MARGIN - 56;
  text(page, 'Per structure', MARGIN, y, { size: 14, font: bold }); y -= 14;
  text(page, 'Each building measured on its own. An edge counts toward the structure of the first facet that has it, so the rows add up to the totals page.', MARGIN, y, { size: 7.5, font, color: GREY }); y -= 12;
  const cols = [{ key: 'name', label: 'Structure', width: 120 }, { key: 'facets', label: 'Facets', width: 50, align: 'right' }, { key: 'area', label: 'Sq ft', width: 70, align: 'right' }, { key: 'squares', label: 'Squares', width: 60, align: 'right' },
    { key: 'pitch', label: 'Pitch', width: 50 }, { key: 'eave', label: 'Eave', width: 50, align: 'right' }, { key: 'rake', label: 'Rake', width: 50, align: 'right' }, { key: 'ridge', label: 'Ridge', width: 45, align: 'right' }, { key: 'hipval', label: 'Hip+val', width: 45, align: 'right' }];
  const row = (name, n, t, b = false) => ({ name, facets: String(n), area: fmt(t.area_sqft, 0), squares: fmt(t.squares, 2), pitch: t.predominant_pitch || '—', eave: fmt(t.eave_ft, 1), rake: fmt(t.rake_ft, 1), ridge: fmt(t.ridge_ft, 1), hipval: fmt(Number(t.hip_ft || 0) + Number(t.valley_ft || 0), 1), _bold: b });
  const t = ctx.m.totals || {};
  y = table(page, font, bold, MARGIN, y, cols, [...structures.map(st => row(st.name, st.facets, st.totals)), row('All structures', (ctx.m.facets || []).length, t, true)]);
  for (const st of structures) {
    if (y < MARGIN + 120) break;
    text(page, st.name, MARGIN, y, { size: 11, font: bold }); y -= 6;
    y = table(page, font, bold, MARGIN, y, [{ key: 'k', label: 'Measure', width: 190 }, { key: 'v', label: 'Value', width: 90, align: 'right' }],
      MEASURE_KEYS.filter(k => Number(st.totals[k] || 0) > 0).map(k => ({ k: TOTAL_LABEL[k], v: fmt(st.totals[k], totalDp(k)) })), { rowH: 12, size: 8 });
  }
}
// ---- end r13-sales ----
// Facet summary (2026-12-16, owner order): every facet on ONE table — number, pitch and its source, roof and plan
// area, squares, azimuth, and the facet's edge count and length. A page per facet burned ~20 pages on a 16-facet
// roof for data that fits a table; the drawing itself is the diagram page and the aerial is the cover. Rows run
// at 12pt, so a page holds ~48 facets; a bigger roof continues the same table on the next page (never back to
// one page per facet).
export const FACET_ROWS_PER_PAGE = 48;
function facetsSummary(ctx, add) {
  const { m, font, bold } = ctx;
  const facets = m.facets || [];
  const cols = [{ key: 'n', label: '#', width: 26, align: 'right' }, { key: 'pitch', label: 'Pitch', width: 52 }, { key: 'src', label: 'Pitch source', width: 96 },
    { key: 'area', label: 'Roof sq ft', width: 72, align: 'right' }, { key: 'plan', label: 'Plan sq ft', width: 72, align: 'right' }, { key: 'sq', label: 'Squares', width: 56, align: 'right' },
    { key: 'az', label: 'Azimuth', width: 56, align: 'right' }, { key: 'edges', label: 'Edges', width: 110 }];
  const srcOf = (f) => isImportSource(m.source) ? 'imported report' : f.pitch_source === 'lidar' ? 'LiDAR plane fit' : f.pitch_source === 'unverified' ? 'unverified' : 'drawn by hand';
  const rows = facets.map((f, i) => {
    const mine = (m.edges || []).filter(e => (e.facet_ids || []).includes(f.id));
    const ft = mine.reduce((a, e) => a + Number(e.length_ft || 0), 0);
    return { n: String(i + 1), pitch: `${f.pitch}/12`, src: srcOf(f), area: fmt(f.area_sqft, 0), plan: fmt(f.area_plan_sqft, 0), sq: fmt(Number(f.area_sqft || 0) / 100, 2), az: `${fmt(f.azimuth_deg, 0)} deg`, edges: mine.length ? `${mine.length} edges, ${fmt(ft, 1)} ft` : 'none tagged' };
  });
  if (!rows.length) return; // no facets (a typed-totals measure): no summary page, exactly as the per-facet loop drew none
  for (let start = 0; start < rows.length; start += FACET_ROWS_PER_PAGE) {
    const page = add(); let y = PAGE_H - MARGIN - 56;
    text(page, start === 0 ? 'Facet summary' : 'Facet summary (continued)', MARGIN, y, { size: 14, font: bold }); y -= 14;
    text(page, 'Every facet in one table. Facet numbers match the diagram page; edge types and lengths are on the totals page.', MARGIN, y, { size: 7.5, font, color: GREY }); y -= 12;
    y = table(page, font, bold, MARGIN, y, cols, rows.slice(start, start + FACET_ROWS_PER_PAGE), { rowH: 12, size: 8 });
    const t = m.totals || {};
    if (start + FACET_ROWS_PER_PAGE >= rows.length) text(page, `All ${rows.length} facets: ${fmt(t.area_sqft, 0)} sq ft, ${fmt(t.squares, 2)} squares, predominant pitch ${t.predominant_pitch || '—'}.`, MARGIN, y, { size: 9, font: bold });
  }
}
function materialsPage(ctx, page, materials) {
  const { font, bold } = ctx;
  let y = PAGE_H - MARGIN - 56;
  text(page, 'Material estimate', MARGIN, y, { size: 14, font: bold }); y -= 14;
  if (!materials) { text(page, 'No material estimate for this report.', MARGIN, y - 10, { size: 10, font }); return; }
  text(page, materials.note, MARGIN, y, { size: 7.5, font, color: GREY }); y -= 12;
  y = table(page, font, bold, MARGIN, y, [{ key: 'name', label: 'Item', width: 210 }, { key: 'basis', label: 'From', width: 170 }, { key: 'qty', label: 'Quantity', width: 80, align: 'right' }, { key: 'unit', label: 'Unit', width: 80 }],
    materials.rows.map(r => ({ name: r.name, basis: r.basis, qty: fmt(r.qty, r.decimals ?? 0), unit: r.unit })));
  const brands = materials.by_brand || [];
  if (brands.length) {
    // Roofr lane 4: one block per catalog category (the brand or product group), quantities at several waste levels.
    const levels = materials.levels || [];
    text(page, 'Quantities by brand and waste level', MARGIN, y, { size: 12, font: bold }); y -= 4;
    text(page, 'Each catalog category is a brand or product group. Area-measured items use the waste level in the column head; other items keep their own waste.', MARGIN, y - 8, { size: 7.5, font, color: GREY }); y -= 14;
    const cols = [{ key: 'name', label: 'Item', width: 540 - 40 - 64 * levels.length }, { key: 'unit', label: 'Unit', width: 40 }, ...levels.map((pct, i) => ({ key: `w${i}`, label: `${fmt(pct, pct % 1 ? 2 : 0)}%`, width: 64, align: 'right' }))];
    let shown = 0, total = 0;
    for (const b of brands) total += b.items.length;
    for (const b of brands) {
      if (y < MARGIN + 80) break;
      text(page, b.category, MARGIN, y, { size: 10, font: bold }); y -= 4;
      const room = Math.max(0, Math.floor((y - MARGIN - 50) / 12) - 1);
      const items = b.items.slice(0, room);
      if (!items.length) break;
      y = table(page, font, bold, MARGIN, y, cols, items.map(it => ({ name: it.name, unit: it.unit, ...Object.fromEntries(it.qty.map((q, i) => [`w${i}`, q == null ? 'n/a' : fmt(q, 0)])) })), { rowH: 12, size: 8 });
      shown += items.length;
    }
    if (shown < total) text(page, `... and ${total - shown} more catalog items (the template preview lists every one).`, MARGIN, Math.max(y, MARGIN + 30), { size: 8, font, color: GREY });
    return;
  }
  text(page, 'Catalog quantities', MARGIN, y, { size: 12, font: bold }); y -= 6;
  const cat = materials.catalog || [];
  if (!cat.length) { text(page, 'No active material items with a measured quantity in this project\'s catalog yet.', MARGIN, y - 10, { size: 9, font, color: GREY }); return; }
  const fit = Math.max(1, Math.floor((y - MARGIN - 44) / 14) - 1);
  y = table(page, font, bold, MARGIN, y, [{ key: 'name', label: 'Catalog item', width: 210 }, { key: 'basis', label: 'Measured by', width: 170 }, { key: 'qty', label: 'Quantity', width: 80, align: 'right' }, { key: 'unit', label: 'Unit', width: 80 }],
    cat.slice(0, fit).map(r => ({ name: r.name, basis: r.basis, qty: r.qty == null ? 'not measured' : fmt(r.qty, 0), unit: r.unit })));
  if (cat.length > fit) text(page, `… and ${cat.length - fit} more catalog items (the template preview lists every one).`, MARGIN, y, { size: 8, font, color: GREY });
}

// Roofr lane 4: the optional attic ventilation page. `v` = ventilationOf() from src/field/ventilation.js. No product, brand or price here:
// it states the code's required net free area and how a balanced layout splits it.
function ventilationPage(ctx, page, v) {
  const { font, bold } = ctx;
  let y = PAGE_H - MARGIN - 56;
  text(page, 'Attic ventilation', MARGIN, y, { size: 14, font: bold }); y -= 16;
  if (!v || !(v.attic_sqft > 0)) { text(page, 'No pitched roof area on this measure, so there is no attic space to size.', MARGIN, y, { size: 10, font }); return; }
  const rows = [
    ['Attic floor area used', `${fmt(v.attic_sqft, 0)} sq ft`, 'Plan area of every pitched facet (flat facets left out)'],
    ['Required net free area, 1/150', `${fmt(v.nfa_150_sqft, 2)} sq ft = ${fmt(v.nfa_150_sqin, 0)} sq in`, 'Area of the vented space / 150'],
    ['Required net free area, 1/300', `${fmt(v.nfa_300_sqft, 2)} sq ft = ${fmt(v.nfa_300_sqin, 0)} sq in`, 'Only when an exception below is met'],
    ['With 1/300: upper vents', `${fmt(v.upper_min_sqin, 0)} to ${fmt(v.upper_max_sqin, 0)} sq in`, '40 to 50 percent of the 1/300 area'],
    ['With 1/300: eave or cornice vents', `${fmt(v.lower_min_sqin, 0)} to ${fmt(v.lower_max_sqin, 0)} sq in`, 'The balance of the 1/300 area'],
  ];
  y = table(page, font, bold, MARGIN, y, [{ key: 'k', label: 'Item', width: 170 }, { key: 'v', label: 'Value', width: 160 }, { key: 'n', label: 'Basis', width: 210 }], rows.map(([k, val, n]) => ({ k, v: val, n })), { rowH: 16, size: 8 });
  for (const l of wrap(font, 8, `${v.rule} ${v.exceptions}`, PAGE_W - 2 * MARGIN)) { text(page, l, MARGIN, y, { size: 8, font }); y -= 10; }
  y -= 6;
  for (const l of wrap(font, 8, v.caution, PAGE_W - 2 * MARGIN)) { text(page, l, MARGIN, y, { size: 8, font, color: GREY }); y -= 10; }
}

function legend(ctx, page, edges, y) {
  const { font } = ctx; let x = MARGIN;
  for (const t of EDGE_TYPES) {
    const total = edges.filter(e => e.type === t).reduce((a, e) => a + Number(e.length_ft || 0), 0);
    line(page, x, y + 3, x + 22, y + 3, { thickness: EDGE_WIDTH[t], dash: EDGE_DASH[t] });
    const label = `${EDGE_LABEL[t]} ${fmt(total, 1)} ft`;
    text(page, label, x + 26, y, { size: 7, font });
    x += 26 + widthOf(font, label, 7) + 10;
    if (x > PAGE_W - MARGIN - 110) { x = MARGIN; y -= 11; }
  }
}

function diagram(ctx, page) {
  const { m, font, bold } = ctx; const facets = m.facets || [], edges = m.edges || [];
  const top = PAGE_H - MARGIN - 44, boxH = 500, boxW = PAGE_W - 2 * MARGIN;
  if (!facets.length) {
    text(page, m.source === 'manual' ? 'Typed totals — no drawing for this measure.' : 'No facets drawn yet.', MARGIN, top - 20, { size: 11, font });
    legend(ctx, page, edges, top - boxH + 4);
    return;
  }
  const o = centroid(facets.flatMap(f => openRing(f.ring)));
  const pts = facets.flatMap(f => openRing(f.ring).map(p => enuFeet(o, p)));
  const minx = Math.min(...pts.map(p => p[0])), maxx = Math.max(...pts.map(p => p[0])), miny = Math.min(...pts.map(p => p[1])), maxy = Math.max(...pts.map(p => p[1]));
  const s = Math.min((boxW - 40) / Math.max(maxx - minx, 1), (boxH - 60) / Math.max(maxy - miny, 1));
  const ox = MARGIN + 20 + ((boxW - 40) - (maxx - minx) * s) / 2, oy = top - boxH + 50 + ((boxH - 60) - (maxy - miny) * s) / 2;
  const toPage = ([x, y]) => [ox + (x - minx) * s, oy + (y - miny) * s]; // y up; north is up
  facets.forEach((f, i) => {
    const ring = openRing(f.ring).map(p => toPage(enuFeet(o, p)));
    const d = `${ring.map(([x, y], k) => `${k ? 'L' : 'M'} ${x.toFixed(2)} ${(PAGE_H - y).toFixed(2)}`).join(' ')} Z`;
    page.drawSvgPath(d, { x: 0, y: PAGE_H, color: FILL, borderWidth: 0 });
    const c = toPage(enuFeet(o, centroid(f.ring)));
    const num = String(i + 1); const pitch = `${f.pitch}/12${f.pitch_source === 'lidar' ? '' : f.pitch_source === 'unverified' ? ' ?' : ' *'}`;
    text(page, num, c[0] - widthOf(bold, num, 11) / 2, c[1] + 2, { size: 11, font: bold });
    text(page, pitch, c[0] - widthOf(font, pitch, 8) / 2, c[1] - 9, { size: 8, font });
  });
  for (const e of edges) {
    const a = toPage(enuFeet(o, e.a)), b = toPage(enuFeet(o, e.b));
    line(page, a[0], a[1], b[0], b[1], { thickness: EDGE_WIDTH[e.type] || 1, dash: EDGE_DASH[e.type] || null });
  }
  // Roofr help center HC-04: whole-foot lengths along the edges; a label wider than its edge is left off (the totals keep the inches)
  for (const l of diagramEdgeLabels(edges, { project: (p) => toPage(enuFeet(o, p)), textWidth: (t, sz) => widthOf(font, t, sz), size: 6 })) {
    page.drawText(winAnsi(l.text), { x: l.x, y: l.y, size: 6, font, color: GREY, rotate: degrees(l.deg) });
  }
  text(page, 'N', PAGE_W - MARGIN - 14, top - 14, { size: 10, font: bold });
  line(page, PAGE_W - MARGIN - 9, top - 40, PAGE_W - MARGIN - 9, top - 18, { thickness: 1 });
  text(page, `Scale: 1 pt = ${fmt(1 / s, 3)} ft`, MARGIN, top - boxH + 30, { size: 8, font, color: GREY });
  text(page, 'Pitch marks: * drawn by hand · ? unverified · none = LiDAR', MARGIN, top - boxH + 20, { size: 8, font, color: GREY });
  legend(ctx, page, edges, top - boxH + 4);
}

function table(page, font, bold, x, y, cols, rows, { size = 9, rowH = 14 } = {}) {
  const widths = cols.map(c => c.width), total = widths.reduce((a, b) => a + b, 0);
  page.drawRectangle({ x, y: y - rowH + 3, width: total, height: rowH, color: FILL });
  let cx = x;
  cols.forEach((c, i) => { const w = widthOf(bold, c.label, size); text(page, c.label, c.align === 'right' ? cx + widths[i] - w - 4 : cx + 4, y - rowH + 7, { size, font: bold }); cx += widths[i]; });
  let yy = y - rowH;
  for (const r of rows) {
    cx = x;
    cols.forEach((c, i) => { const v = String(r[c.key] ?? ''); const f = r._bold ? bold : font; const w = widthOf(f, v, size); text(page, v, c.align === 'right' ? cx + widths[i] - w - 4 : cx + 4, yy - rowH + 7, { size, font: f }); cx += widths[i]; });
    line(page, x, yy - rowH + 3, x + total, yy - rowH + 3, { thickness: 0.3, color: GREY });
    yy -= rowH;
  }
  return yy - 10;
}

function tables(ctx, page) {
  const { m, font, bold } = ctx; const t = m.totals || {};
  let y = PAGE_H - MARGIN - 50;
  text(page, 'Totals', MARGIN, y, { size: 12, font: bold }); y -= 6;
  y = table(page, font, bold, MARGIN, y, [{ key: 'k', label: 'Measure', width: 190 }, { key: 'v', label: 'Value', width: 90, align: 'right' }],
    MEASURE_KEYS.map(k => ({ k: TOTAL_LABEL[k], v: fmt(t[k], totalDp(k)) })));
  let y2 = PAGE_H - MARGIN - 50;
  text(page, `Area by pitch · predominant ${t.predominant_pitch || '—'}`, MARGIN + 310, y2, { size: 12, font: bold }); y2 -= 6;
  y2 = table(page, font, bold, MARGIN + 310, y2, [{ key: 'p', label: 'Pitch', width: 60 }, { key: 'a', label: 'Sq ft', width: 85, align: 'right' }, { key: 's', label: 'Squares', width: 85, align: 'right' }],
    (t.by_pitch || []).length ? t.by_pitch.map(b => ({ p: `${b.pitch}/12`, a: fmt(b.area_sqft, 0), s: fmt(b.squares, 2) })) : [{ p: '—', a: '—', s: '—' }]);
  if ((m.facets || []).length) {
    // Roofr lane 4: total, pitched, flat, two-story and two-layer area (flags are set per facet on the measure page).
    const a = areaLines(m.facets);
    y2 -= 2; text(page, 'Roof area lines (sq ft)', MARGIN + 310, y2, { size: 12, font: bold }); y2 -= 6;
    y2 = table(page, font, bold, MARGIN + 310, y2, [{ key: 'k', label: 'Area', width: 170 }, { key: 'v', label: 'Sq ft', width: 60, align: 'right' }],
      [['Total', t.area_sqft], ['Pitched (1/12 and up)', a.area_pitched_sqft], ['Flat (0/12)', a.area_flat_sqft], ['Two-story', a.area_two_story_sqft], ['Two-layer', a.area_two_layer_sqft]].map(([k, v]) => ({ k, v: fmt(v, 0) })), { rowH: 12, size: 8 });
  }
  y = Math.min(y, y2) - 8;
  text(page, 'Edges', MARGIN, y, { size: 12, font: bold }); y -= 6;
  const byType = EDGE_TYPES.map(k => { const es = (m.edges || []).filter(e => e.type === k); return { type: EDGE_LABEL[k], n: es.length, ft: fmt(es.reduce((a, e) => a + Number(e.length_ft || 0), 0), 1) }; }).filter(r => r.n > 0);
  y = table(page, font, bold, MARGIN, y, [{ key: 'type', label: 'Type', width: 140 }, { key: 'n', label: 'Count', width: 60, align: 'right' }, { key: 'ft', label: 'Feet', width: 80, align: 'right' }],
    byType.length ? byType : [{ type: m.source === 'manual' ? 'typed totals (see left)' : 'none tagged', n: '', ft: '' }]);
  text(page, 'Waste', MARGIN, y, { size: 12, font: bold }); y -= 6;
  y = table(page, font, bold, MARGIN, y, [{ key: 'pct', label: 'Waste %', width: 80, align: 'right' }, { key: 'a', label: 'Sq ft', width: 90, align: 'right' }, { key: 's', label: 'Squares', width: 90, align: 'right' }, { key: 'note', label: '', width: 120 }],
    (t.waste || []).map(w => ({ pct: fmt(w.pct, w.pct % 1 ? 2 : 0), a: fmt(w.area_sqft, 0), s: fmt(w.squares, 2), note: w.recommended ? 'recommended' : '', _bold: !!w.recommended })));
  text(page, WASTE_FORMULA, MARGIN, y, { size: 8, font, color: GREY }); y -= 12;
  text(page, 'Pitch per facet: lidar = plane fit on KyFromAbove QL2 points (RANSAC, residual at or under 0.15 ft); drawn = set by hand; unverified = LiDAR could not confirm it.', MARGIN, y, { size: 7.5, font, color: GREY }); y -= 11;
  // Facet detail lines run down to MARGIN + 52; when they run out of room one line says how many were left out, and the Drive
  // note below always gets its own line (never overprinted on the last facet line).
  const facets = m.facets || [];
  for (const [i, f] of facets.entries()) {
    if (y < MARGIN + 52) { text(page, `… and ${facets.length - i} more facets (all of them are in the CSV).`, MARGIN, y, { size: 8, font, color: GREY }); y -= 10; break; }
    const l = f.lidar;
    text(page, `Facet ${i + 1}: ${f.pitch}/12 ${f.pitch_source}${l ? ` · ${l.points ?? '—'} pts · rms ${l.rms_ft ?? '—'} ft${l.reason ? ` · ${l.reason}` : ''}` : ''} · ${fmt(f.area_sqft, 0)} sq ft`, MARGIN, y, { size: 8, font, color: GREY });
    y -= 10;
  }
  if (m.drive_file_id == null) text(page, 'Not mirrored to Drive yet.', MARGIN, Math.max(y, MARGIN + 30), { size: 8, font, color: GREY });
}

// ---------- proposals, change orders, material orders (Roofr plan 3) ----------
// Pure renderers: a view object in, Uint8Array bytes out; callers hash and store them. The caller pins `at` so the same
// input renders to the same bytes — the hash a signer saw must stay verifiable.
const PAGE = [612, 792]; const M = 54; const W = PAGE[0] - 2 * M;
const INK = rgb(0.09, 0.1, 0.12); const MUTED = rgb(0.45, 0.47, 0.52); const LINE = rgb(0.89, 0.9, 0.91); const SOFT = rgb(0.88, 0.94, 0.91); const ACCENT = rgb(0.06, 0.42, 0.36);
// Proposal density fix (2026-12-16): the Cover 3 house band — navy with an amber rule — and the pale callout fill.
const NAVY = rgb(0.07, 0.15, 0.29); const AMBER = rgb(0.96, 0.65, 0.14); const CALLOUT = rgb(0.93, 0.95, 0.98); const BAND_SUB = rgb(0.78, 0.84, 0.94);
// Helvetica is WinAnsi: a character outside it becomes '?' instead of throwing.
const clean = (s) => String(s ?? '').replace(/\r/g, '').replace(/[^\x20-\x7E\xA0-\xFF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026\n]/g, '?');
// Cover display cleanup (2026-12-16): a customer name stored all-lowercase or all-uppercase is title-cased
// (mixed case is the record's own styling and is left alone), and a trailing standalone number that is also
// the trailing token of the job code is a branch/tag suffix of the code, not part of the person's name
// ("robin callahan 1234" on job 26-100-1234 is Robin Callahan). A trailing number that does not match the job code
// is part of the record and stays.
const NAME_PARTICLES = new Set(['van', 'von', 'de', 'del', 'der', 'di', 'le']);
export function displayName(raw, jobCode) {
  let name = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!name) return name;
  const codeTail = String(jobCode ?? '').trim().split(/[-\s]/).filter(Boolean).pop() || '';
  const words = name.split(' ');
  if (words.length > 1 && /^\d+$/.test(words[words.length - 1]) && codeTail && words[words.length - 1] === codeTail) words.pop();
  name = words.join(' ');
  if (/[A-Za-z]/.test(name) && (name === name.toLowerCase() || name === name.toUpperCase())) {
    name = name.toLowerCase().split(' ').map((w, i) => (i > 0 && NAME_PARTICLES.has(w)) ? w : w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }
  return name;
}
// US phone numbers print as (AAA) BBB-CCCC; anything else (short, non-US, extensions) prints as stored.
export function formatPhone(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return s;
  const d = s.replace(/\D/g, '');
  const ten = d.length === 10 ? d : (d.length === 11 && d.startsWith('1') ? d.slice(1) : null);
  return ten ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : s;
}
const signedMoney = (c) => `${c < 0 ? '-' : '+'}${money(Math.abs(c))}`;

export async function newDoc({ title, at }) {
  const doc = await PDFDocument.create();
  const when = at instanceof Date ? at : new Date(at || 0);
  doc.setTitle(clean(title)); doc.setProducer('RankHub'); doc.setCreator('RankHub Field'); doc.setCreationDate(when); doc.setModificationDate(when);
  return { doc, font: await doc.embedFont(StandardFonts.Helvetica), bold: await doc.embedFont(StandardFonts.HelveticaBold) };
}
export function wrap(font, size, text, width) {
  const out = [];
  for (const para of clean(text).split('\n')) {
    const words = para.split(/\s+/).filter(Boolean); let line = '';
    if (!words.length) { out.push(''); continue; }
    for (const w of words) { const t = line ? `${line} ${w}` : w; if (!line || font.widthOfTextAtSize(t, size) <= width) line = t; else { out.push(line); line = w; } }
    out.push(line);
  }
  return out;
}
// Top-down text cursor: adds pages as it runs out of room; finish() stamps the footer on every page.
// r6 photoai: opts.imagery puts the KyFromAbove credit (imageryLine) under the footer on every page, for documents
// built on a measure drawn on KyFromAbove imagery (proposal, change order, material order; Roofr plan 2 Attribution).
export class Flow {
  constructor(ctx, footer, { imagery = false, imageryDate = null } = {}) { this.ctx = ctx; this.footer = footer; this.imagery = imagery ? imageryLine(imageryDate) : null; this.page = null; this.y = 0; this.addPage(); }
  addPage() { this.page = this.ctx.doc.addPage(PAGE); this.y = PAGE[1] - M; return this.page; }
  need(h) { if (this.y - h < M + 24) this.addPage(); }
  text(str, { size = 10, font = this.ctx.font, color = INK, x = M, width = W, gap = 3 } = {}) {
    for (const line of wrap(font, size, str, width)) { this.need(size + gap); if (line) this.page.drawText(line, { x, y: this.y - size, size, font, color }); this.y -= size + gap; }
  }
  h1(s) { this.text(s, { size: 20, font: this.ctx.bold, gap: 8 }); }
  h2(s) { this.y -= 6; this.text(s, { size: 13, font: this.ctx.bold, gap: 6 }); }
  muted(s) { this.text(s, { size: 9, color: MUTED }); }
  rule() { this.need(10); this.page.drawLine({ start: { x: M, y: this.y - 4 }, end: { x: M + W, y: this.y - 4 }, thickness: 0.6, color: LINE }); this.y -= 10; }
  space(h = 8) { this.y -= h; }
  // columns: [{ label, w (fraction of W), align }]; rows: string[][]
  table(columns, rows, { highlight = false } = {}) {
    const size = 9; const rowH = 15; const xs = []; let x = M;
    for (const c of columns) { xs.push(x); x += c.w * W; }
    const cell = (y, i, s, font) => {
      const c = columns[i]; const maxW = c.w * W - 6; let t = clean(s);
      while (t.length > 1 && font.widthOfTextAtSize(t, size) > maxW) t = t.slice(0, -1);
      const tw = font.widthOfTextAtSize(t, size);
      if (t) this.page.drawText(t, { x: c.align === 'right' ? xs[i] + c.w * W - 3 - tw : xs[i] + 3, y: y + 4, size, font, color: INK });
    };
    const header = () => { this.need(rowH); const y = this.y - rowH; this.page.drawRectangle({ x: M, y, width: W, height: rowH, color: highlight ? SOFT : LINE }); columns.forEach((c, i) => cell(y, i, c.label, this.ctx.bold)); this.y = y; };
    header();
    for (const r of rows) {
      if (this.y - rowH < M + 24) { this.addPage(); header(); }
      const y = this.y - rowH;
      this.page.drawLine({ start: { x: M, y }, end: { x: M + W, y }, thickness: 0.4, color: LINE });
      r.forEach((s, i) => cell(y, i, s, this.ctx.font));
      this.y = y;
    }
  }
  // low: stamp below the usual spot — used when other documents (a measurement report, attachments) are appended
  // after this flow, because those pages carry their own footer higher up. The count is read when finish() runs,
  // so a caller that appends pages first gets honest "Page i of n" totals for the whole file.
  finish({ low = false } = {}) {
    const pages = this.ctx.doc.getPages();
    pages.forEach((p, i) => {
      p.drawText(clean(`${this.footer}  ·  Page ${i + 1} of ${pages.length}`), { x: M, y: low ? 22 : M - 16, size: 8, font: this.ctx.font, color: MUTED });
      if (this.imagery) p.drawText(clean(this.imagery), { x: M, y: low ? 11 : M - 27, size: 7.5, font: this.ctx.font, color: MUTED });
    });
  }
}
// Right-aligned label/value pairs; [label, value, bold]
export function totalsBlock(f, ctx, pairs) {
  for (const [k, v, b] of pairs) {
    f.need(14); const font = b ? ctx.bold : ctx.font; const tw = font.widthOfTextAtSize(clean(v), 10);
    f.page.drawText(clean(k), { x: M + W * 0.6, y: f.y - 10, size: 10, font, color: INK });
    f.page.drawText(clean(v), { x: M + W - tw, y: f.y - 10, size: 10, font, color: INK });
    f.y -= 14;
  }
}
// signature: { png: Buffer, name, email, signed_at, ip, hash }
export async function signatureBlock(f, ctx, signature, what, heading = 'Signature') {
  f.need(300); f.h2(heading);
  f.text(`Signed by ${signature.name}${signature.email ? ` <${signature.email}>` : ''}`);
  f.text(`Date and time: ${businessTime(signature.signed_at)} ET`);
  if (what) f.text(what);
  f.text(`IP address: ${signature.ip || 'not recorded'}`);
  f.text(`Document hash (SHA-256 of the document the signer viewed): ${signature.hash}`, { size: 8 });
  try {
    const png = await embedPngSafe(ctx.doc, signature.png, { maxPixels: SMALL_PNG_PIXELS });
    const s = png.scale(Math.min(300 / png.width, 120 / png.height, 4));
    f.need(s.height + 20);
    f.page.drawRectangle({ x: M, y: f.y - s.height - 6, width: s.width + 12, height: s.height + 12, borderColor: LINE, borderWidth: 0.6 });
    f.page.drawImage(png, { x: M + 6, y: f.y - s.height, width: s.width, height: s.height });
    f.y -= s.height + 18;
  } catch { f.muted('Signature image could not be embedded; the stored PNG is the record.'); }
}

// The page and PDF use the same bundled script face. The PDF keeps the typed
// name in its caption as searchable text, including when the signature is an image.
let signatureFont;
export async function repSignatureBlock(f, ctx, rep, company) {
  company = rep?.company ?? company;
  if (!rep?.text) return;
  const { createCanvas, GlobalFonts } = await import('@napi-rs/canvas');
  signatureFont ||= GlobalFonts.registerFromPath(fileURLToPath(new URL('../../public/fonts/allura/Allura-Regular.ttf', import.meta.url)), 'RankHub Signature');
  if (!signatureFont) throw new Error('Could not load the representative signature font');
  const width = W - 12, height = 34, scale = 3;
  const canvas = createCanvas(Math.ceil(width * scale), height * scale);
  const pen = canvas.getContext('2d');
  pen.scale(scale, scale);
  pen.font = '30px "RankHub Signature"';
  const metrics = pen.measureText(rep.text);
  const inkWidth = Math.max(metrics.width, metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight, 1);
  const factor = Math.min(1, (width - 6) / inkWidth, (height - 4) / Math.max(1, metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent));
  pen.scale(factor, factor);
  pen.fillText(rep.text, 3 / factor + Math.max(0, metrics.actualBoundingBoxLeft), (height - 3) / factor - metrics.actualBoundingBoxDescent);
  const image = await embedPngSafe(ctx.doc, await canvas.encode('png'));
  f.space(8); f.need(80);
  f.text('Company representative', { font: ctx.bold });
  f.page.drawImage(image, { x: M + 4, y: f.y - 28, width, height });
  f.page.drawLine({ start: { x: M, y: f.y - 28 }, end: { x: M + W, y: f.y - 28 }, thickness: 0.6, color: LINE });
  f.y -= 34;
  f.text(signatureCaption(rep.text, company) + (rep.name ? ' (typed signature)' : ''), { size: 9, color: MUTED });
}

// r11 BUG-026 (2026-10-05): the workspace branding (src/field/settings.js branding(): logo + #rrggbb colour, both
// validated on save) on the proposal PDF. A PNG or JPEG data-URL logo is embedded at the top of the first page; WebP,
// GIF and https:// logos are not fetched or converted here (the PDF renders offline), so they are skipped. The colour
// tints the title, the top rule and the SIGNED line. No branding = the old look, byte for byte.
export function brandOf(branding) {
  const out = { logo: null, color: null };
  const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(branding?.logo || ''));
  if (m) out.logo = { mime: m[1], bytes: Buffer.from(m[2], 'base64') };
  const c = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(branding?.color || ''));
  if (c) out.color = rgb(parseInt(c[1], 16) / 255, parseInt(c[2], 16) / 255, parseInt(c[3], 16) / 255);
  return out;
}
async function drawLogo(f, ctx, brand) {
  if (!brand.logo) return false;
  try {
    const img = brand.logo.mime === 'png' ? await embedPngSafe(ctx.doc, brand.logo.bytes, { maxPixels: SMALL_PNG_PIXELS }) : await ctx.doc.embedJpg(brand.logo.bytes);
    const s = img.scale(Math.min(180 / img.width, 56 / img.height, 1));
    f.need(s.height + 8); f.page.drawImage(img, { x: M, y: f.y - s.height, width: s.width, height: s.height }); f.y -= s.height + 8;
    return true;
  } catch { return false; } // a logo the PDF library cannot read never blocks the proposal
}

// Proposal PDF. view = proposals.readProposal() shape. opts: signed, signature (see signatureBlock), at (pinned Date),
// L3 (RX-w8-08, RX-w3-26): the Photos pages of a proposal whose Photos section has a layout: per = 1, 2, 4 or 6 images a page, [columns, rows].
// Each image is scaled to fit its cell with its caption under it (the caption typed for this proposal, "(with markup)" when it is the
// photo editor's marked-up version). A page holds exactly per cells; the last page may hold fewer. An image the PDF library cannot read
// leaves its cell empty and never blocks the proposal.
export const ALBUM_GRID = { 1: [1, 1], 2: [1, 2], 4: [2, 2], 6: [2, 3] };
async function drawAlbum(f, ctx, more, per) {
  const [cols, rows] = ALBUM_GRID[per] || ALBUM_GRID[4];
  const gap = 12;
  f.addPage();
  for (let start = 0; start < more.length; start += per) {
    if (start > 0) f.addPage();
    f.h2(start === 0 ? 'Photos' : 'Photos (continued)');
    const top = f.y; const bottom = M + 30;
    const cellW = (W - gap * (cols - 1)) / cols; const cellH = (top - bottom - gap * (rows - 1)) / rows;
    const slice = more.slice(start, start + per);
    for (const [k, ph] of slice.entries()) {
      const x0 = M + (k % cols) * (cellW + gap); const y0 = top - Math.floor(k / cols) * (cellH + gap);
      const label = `Photo ${start + k + 2}${ph.marked_up ? ' (with markup)' : ''}${ph.caption ? `: ${ph.caption}` : ''}`;
      const cap = wrap(ctx.font, 8, label, cellW).slice(0, 2);
      const capH = cap.length * 10 + 4;
      try {
        const img = ph.mime === 'image/png' ? await embedPngSafe(ctx.doc, ph.buffer) : await ctx.doc.embedJpg(ph.buffer);
        const sc = img.scale(Math.min(cellW / img.width, (cellH - capH) / img.height));
        f.page.drawImage(img, { x: x0 + (cellW - sc.width) / 2, y: y0 - sc.height, width: sc.width, height: sc.height });
        cap.forEach((ln, i) => f.page.drawText(ln, { x: x0, y: y0 - sc.height - 10 - i * 10, size: 8, font: ctx.font, color: MUTED }));
      } catch { /* a bad image never blocks the proposal */ }
    }
    f.y = top - Math.ceil(slice.length / cols) * (cellH + gap);
  }
}
// report (Buffer of the measure report PDF to append) and photos ([{ buffer, mime, caption }], the first is the cover).
// r12 BQ-28: cosignature (the second signer's block), attachments ([{ id, filename, bytes, excluded }] PDFs; L5 RX-w3-27: one whose id has a
// 'pdf' section in view.sections goes where that section sits (pdfSlots), every other one is appended after the
// report) and every attached photo beyond the cover on its own Photos pages (annotated thumbs when photo markup is on).
export async function proposalPdf(view, { signed = false, signature = null, cosignature = null, at, report = null, photos = [], attachments = [] } = {}) {
  const ctx = await newDoc({ title: `Proposal ${view.number || ''}`.trim(), at });
  const b = view.business || {}; const c = view.customer || {};
  // Lane B RF-05: what was signed = every chosen option (multi-select) plus the upgrades the customer ticked.
  const chosenKeys = view.chosen_options && view.chosen_options.length ? view.chosen_options : view.chosen_option ? [view.chosen_option] : [];
  const chosenUp = view.chosen_upgrades || {};
  const upgradesOf = (o) => { const all = o.upgrades || []; const want = chosenUp[o.key]; return want === undefined ? all.filter(u => u.default_on) : all.filter(u => want.includes(String(u.id))); };
  const chosenParts = chosenKeys.map(k => view.options.find(o => o.key === k)).filter(Boolean).map(o => { const ups = upgradesOf(o); const cents = ups.reduce((a, u) => a + Number(u.price_cents), 0); const tax = Math.round(cents * (Number(o.tax_rate_bp) || 0) / 10000); return { option: o, upgrades: ups, total_cents: (Number(o.total_cents) || 0) + cents + tax }; });
  const chosen = chosenParts.length ? { label: chosenParts.map(p => p.option.label).join(' + '), total_cents: chosenParts.reduce((a, p) => a + p.total_cents, 0) } : null;
  const f = new Flow(ctx, `Proposal ${view.number || `#${view.id}`}${b.name ? `  ·  ${b.name}` : ''}`, { imagery: !!view.imagery });
  const brand = brandOf(view.branding); // r11 BUG-026
  // L3 (RX-w8-07): signature and initials pills fill from the signers; before signing they are a labelled blank line.
  const plan = planOf(withPills(view.sections, signersFrom(view.cosigner?.name, signed ? [signature, cosignature].filter(Boolean).map(x => ({ signer_name: x.name, signed_at: x.signed_at })) : [], v => `${businessTime(v)} ET`))); const cov = coverOf(view.cover_layout, view.cover_title); // Roofr lane H (RX-w8-04/05/06)
  const coverPhoto = cov.layout === 'minimal' ? null : photos[0];
  const drawCover = async () => {
    if (!coverPhoto) return;
    try {
      const img = coverPhoto.mime === 'image/png' ? await embedPngSafe(ctx.doc, coverPhoto.buffer) : await ctx.doc.embedJpg(coverPhoto.buffer);
      const s = img.scale(Math.min(W / img.width, 260 / img.height));
      f.need(s.height + 8); f.page.drawImage(img, { x: M, y: f.y - s.height, width: s.width, height: s.height }); f.y -= s.height + 4;
      if (coverPhoto.caption) f.muted(coverPhoto.caption);
    } catch { /* a bad image never blocks the proposal */ }
  };
  if (cov.layout === 'photo_top') await drawCover();
  // Cover 3 band (2026-12-16 density fix): navy band with an amber rule carrying the company, the title and the
  // proposal meta, instead of a title marooned on a mostly blank first page. Sections then flow — no page of a
  // proposal is spent on one block any more.
  const headline = cov.title || `Proposal ${view.number || ''}`.trim();
  const headLines = wrap(ctx.bold, 19, headline, W);
  const metaLine = [`Proposal ${view.number || `#${view.id}`}`, view.created_at ? `Prepared ${businessTime(view.created_at)} ET` : '', view.expires_at ? `Valid until ${businessTime(view.expires_at)} ET` : '', `Job ${view.job.job_code}`].filter(Boolean).join('  ·  ');
  const bandH = 46 + headLines.length * 24 + 20;
  f.page.drawRectangle({ x: 0, y: PAGE[1] - bandH, width: PAGE[0], height: bandH, color: NAVY });
  f.page.drawRectangle({ x: 0, y: PAGE[1] - bandH - 4, width: PAGE[0], height: 4, color: AMBER });
  let by = PAGE[1] - 34;
  if (b.name) { f.page.drawText(clean(b.name), { x: M, y: by, size: 12, font: ctx.bold, color: AMBER }); by -= 28; }
  for (const ln of headLines) { f.page.drawText(clean(ln), { x: M, y: by, size: 19, font: ctx.bold, color: rgb(1, 1, 1) }); by -= 24; }
  f.page.drawText(clean(metaLine), { x: M, y: by - 2, size: 9, font: ctx.font, color: BAND_SUB });
  f.y = PAGE[1] - bandH - 24;
  await drawLogo(f, ctx, brand);
  // Prepared for / Prepared by (2026-12-16): two ruled blocks in one pale panel under the band, instead of
  // loose floating lines. Every line comes from the record (contact, job, business brand); a field the
  // record does not carry is simply left out. The customer name goes through displayName (title-case +
  // job-code tag strip) and phones through formatPhone.
  {
    const AMBER_DARK = rgb(0.66, 0.43, 0.04);
    const colW = W / 2 - 18; const colX = [M + 12, M + W / 2 + 6];
    const block = (label, lines) => [{ t: label, size: 7.5, font: ctx.bold, color: AMBER_DARK, gap: 4 }, ...lines];
    const custName = displayName(c.name || view.job.customer_name, view.job.job_code);
    const left = block('PREPARED FOR', [
      ...(custName ? [{ t: custName, size: 13, font: ctx.bold, color: NAVY, gap: 3 }] : []),
      ...(c.company ? [{ t: String(c.company).trim(), size: 10, font: ctx.font, color: INK, gap: 3 }] : []),
      ...(view.job.address ? [{ t: view.job.address, size: 9.5, font: ctx.font, color: INK, gap: 3 }] : []),
      ...([formatPhone(c.phone), c.email].filter(Boolean).length ? [{ t: [formatPhone(c.phone), c.email].filter(Boolean).join('  ·  '), size: 9, font: ctx.font, color: MUTED, gap: 3 }] : []),
    ]);
    const preparer = String(b.contact_name || b.salesperson_name || view.rep_signature?.name || '').trim();
    const right = block('PREPARED BY', [
      ...(b.name ? [{ t: b.name, size: 11.5, font: ctx.bold, color: NAVY, gap: 3 }] : []),
      ...(preparer && preparer !== b.name ? [{ t: preparer, size: 10, font: ctx.font, color: INK, gap: 3 }] : []),
      ...(b.address ? [{ t: b.address, size: 9.5, font: ctx.font, color: INK, gap: 3 }] : []),
      ...([formatPhone(b.phone), b.email, b.website].filter(Boolean).length ? [{ t: [formatPhone(b.phone), b.email, b.website].filter(Boolean).join('  ·  '), size: 9, font: ctx.font, color: MUTED, gap: 3 }] : []),
    ]);
    const wrapped = [left, right].map(lines => lines.map(l => ({ ...l, rows: wrap(l.font, l.size, l.t, colW) })));
    const colH = wrapped.map(lines => lines.reduce((a, l) => a + l.rows.length * (l.size + l.gap), 0));
    const panelH = Math.max(...colH) + 14;
    f.need(panelH + 8);
    const top = f.y;
    f.page.drawRectangle({ x: M, y: top - panelH, width: W, height: panelH, color: CALLOUT });
    f.page.drawRectangle({ x: M, y: top - panelH, width: 3, height: panelH, color: AMBER });
    f.page.drawLine({ start: { x: M + W / 2, y: top - 8 }, end: { x: M + W / 2, y: top - panelH + 8 }, thickness: 0.6, color: LINE });
    wrapped.forEach((lines, ci) => {
      let y = top - 7;
      for (const l of lines) for (const row of l.rows) { if (row) f.page.drawText(clean(row), { x: colX[ci], y: y - l.size, size: l.size, font: l.font, color: l.color }); y -= l.size + l.gap; }
    });
    f.y = top - panelH - 6;
  }
  if (signed && chosen) { f.space(); f.text(`SIGNED ${businessTime(signature?.signed_at || at)} ET  —  ${chosen.label}, ${money(chosen.total_cents)}`, { font: ctx.bold, color: brand.color || ACCENT }); }
  // The investment callout: every priced option's total, on the cover, before any detail.
  const priced = view.options.filter(o => o.ready && o.total_cents != null);
  if (priced.length) {
    const callLines = (signed && chosen ? [{ label: chosen.label, total_cents: chosen.total_cents }] : priced).map(o => ({ t: `${o.label} — Total investment  ${money(o.total_cents)}`, bold: true }));
    const boxH = callLines.length * 17 + 12;
    f.need(boxH + 8);
    f.page.drawRectangle({ x: M, y: f.y - boxH + 6, width: W, height: boxH, color: CALLOUT });
    f.page.drawRectangle({ x: M, y: f.y - boxH + 6, width: 3, height: boxH, color: AMBER });
    for (const cl of callLines) { const tw = ctx.bold.widthOfTextAtSize(clean(cl.t), 12); f.page.drawText(clean(cl.t), { x: M + 12, y: f.y - 12, size: 12, font: ctx.bold, color: NAVY }); f.y -= 17; void tw; }
    f.y -= 2;
  }
  f.rule();
  // Summary: the proposal's own introduction when it has one; otherwise a summary built only from its data.
  if (plan.show('intro')) {
    f.h2('Summary');
    if (view.intro) f.text(view.intro);
    else {
      const mt0 = view.measure_totals || {};
      const optNames = view.options.map(o => o.label).join(', ');
      f.text(`This proposal covers ${optNames || 'the work described below'} for the property above${b.name ? `, prepared by ${b.name}` : ''}.`);
      if (mt0.area_sqft || mt0.squares) f.text(`The roof was measured at ${mt0.area_sqft ? `${fmt(mt0.area_sqft, 0)} sq ft` : ''}${mt0.area_sqft && mt0.squares ? ' (' : ''}${mt0.squares ? `${fmt(mt0.squares, 2)} squares` : ''}${mt0.area_sqft && mt0.squares ? ')' : ''}${mt0.predominant_pitch ? `, predominant pitch ${mt0.predominant_pitch}` : ''}${view.measure_id ? ` — measurement #${view.measure_id}, with the full report in the appendix` : ''}.`);
      if (priced.length === 1) f.text(`The total investment for ${priced[0].label} is ${money(priced[0].total_cents)}, itemized below.`);
      else if (priced.length > 1) f.text(`Each option is itemized below with its own total; the options are alternatives unless one says it adds to another.`);
    }
    f.space();
  }
  // Roof at a glance: the frozen measure totals, when the proposal carries them.
  const mt = view.measure_totals;
  if (mt && (mt.area_sqft || mt.squares || mt.predominant_pitch)) {
    f.h2('Roof at a glance');
    const rows = MEASURE_KEYS.filter(k => Number(mt[k] || 0) > 0).map(k => [TOTAL_LABEL[k], fmt(mt[k], totalDp(k))]);
    if (view.measure_id) rows.push(['Measurement', `#${view.measure_id}`]);
    if (rows.length) f.table([{ label: 'Measure', w: 0.6, align: 'left' }, { label: 'Value', w: 0.4, align: 'right' }], rows);
    f.space();
  }
  // L3 (RX-w3-24): a text section is plain (as always) or rich (the safe Markdown subset); the two bold/italic faces are embedded only then.
  let rich = null;
  const drawText = async (sec) => {
    f.h2(sec.name);
    if (sec.format === 'rich') { rich ||= await richFonts(ctx, [...plan.before, ...plan.after]); drawRich(f, parseRich(sec.content), { fonts: rich, clean, M, W, brand: brand.color, ink: INK, soft: SOFT, line: LINE }); } else f.text(sec.content);
    f.space();
  };
  for (const sec of plan.before) await drawText(sec);
  if (cov.layout === 'classic') await drawCover();
  const mark = { front: ctx.doc.getPageCount() }; // L5 RX-w3-27: page counts where an attached PDF section can be inserted afterwards
  let firstOption = true;
  for (const o of view.options) {
    const isChosen = signed && chosenKeys.includes(o.key);
    // Density fix: options flow on from the cover and from each other (a fresh page only when the block will not
    // fit), instead of one forced page per option leaving most of each page blank.
    if (!firstOption) f.rule();
    firstOption = false;
    f.need(190);
    f.h2(`${o.label}${isChosen ? '  —  CHOSEN' : ''}${o.ready ? '' : '  (not priced yet)'}`);
    if (o.description) f.text(o.description);
    if (o.notice) f.muted(o.notice);
    const cols = [{ label: 'Item', w: view.show_qty || view.show_unit_price ? 0.5 : 0.8, align: 'left' }];
    if (view.show_qty) cols.push({ label: 'Qty', w: 0.12, align: 'right' }, { label: 'Unit', w: 0.1, align: 'left' });
    if (view.show_unit_price) cols.push({ label: 'Unit price', w: 0.14, align: 'right' });
    cols.push({ label: 'Amount', w: Math.max(0.14, 1 - cols.reduce((a, x) => a + x.w, 0)), align: 'right' });
    const lineRow = l => {
      const r = [l.name];
      if (view.show_qty) r.push(String(l.qty), l.unit || '');
      if (view.show_unit_price) r.push(l.unit_price_cents == null ? 'not priced' : money(l.unit_price_cents));
      r.push(view.show_line_subtotals === false ? '' : l.line_total_cents == null ? 'not priced' : money(l.line_total_cents)); // L2 (RX-w8-23): line subtotals can be switched off
      return r;
    };
    // R5a #74: a section header row (name, then its subtotal in the Amount column) ahead of its lines; no sections = the plain list.
    const rows = [];
    for (const g of o.section_groups || [{ name: '', lines: o.lines, plain: true }]) {
      if (!g.plain) { const h = new Array(cols.length).fill(''); h[0] = `${g.name || 'Other items'} (section subtotal)`; h[cols.length - 1] = view.show_section_subtotals === false ? '' : g.subtotal_cents == null ? 'not priced' : money(g.subtotal_cents); if (view.show_section_subtotals === false) h[0] = g.name || 'Other items'; rows.push(h); }
      for (const l of g.lines.filter(x => x.show !== false)) rows.push(lineRow(l));
    }
    f.table(cols, rows, { highlight: isChosen });
    f.space(4);
    if (!o.ready) { f.muted(`Not priced yet: ${(o.incomplete || []).join(', ')}`); continue; }
    const pairs = [];
    if (o.adjustment_cents) pairs.push(['Adjustment', `${o.adjustment_cents < 0 ? '-' : ''}${money(Math.abs(o.adjustment_cents))}`, false]); // L2: the typed subtotal differs from the lines
    pairs.push(['Subtotal', money(o.subtotal_cents), false]);
    if (o.discount_cents) pairs.push(['Discount', `-${money(o.discount_cents)}`, false]);
    // Customer sales tax only when the proposal sets a rate (default 0: no tax line).
    if (o.tax_rate_bp || o.tax_cents) pairs.push([o.tax_mixed || o.tax_overridden || !o.tax_rate_bp ? 'Sales tax' : `Sales tax (${(o.tax_rate_bp / 100).toFixed(2)}%)`, money(o.tax_cents), false]);
    pairs.push(['Total', money(o.total_cents), true]);
    totalsBlock(f, ctx, pairs);
    // Lane B RF-05: optional upgrades, each with its own price; ticked ones are marked once the proposal is signed.
    const ups = o.upgrades || [];
    if (ups.length) {
      f.space(4);
      f.text('Optional upgrades', { font: ctx.bold });
      const picked = isChosen ? upgradesOf(o).map(u => u.id) : null;
      for (const u of ups) f.text(`${picked ? (picked.includes(u.id) ? '[x] ' : '[ ] ') : u.default_on ? '(included unless unticked)  ' : ''}${u.name}${u.description ? `: ${u.description}` : ''}  —  ${money(u.price_cents)}`);
      if (isChosen) { const part = chosenParts.find(p => p.option.key === o.key); if (part && part.upgrades.length) f.muted(`With the ticked upgrades: ${money(part.total_cents)}`); }
    }
  }
  if (view.product_specs?.length) {
    f.h2('Product specifications');
    for (const [i, spec] of view.product_specs.entries()) {
      f.text(`${spec.label}: ${view.chosen_product_specs?.[i] || spec.choices.join(', ')}`);
    }
  }
  const notes = offerNotes(view); // 2026-11-13: trip fee credit, priority scheduling; notes only, no total changes
  if (view.financing?.offered) notes.push(FINANCING_NOTE); // RX-w8-26: the GoodLeap line, only while the toggle is on and a login is saved
  if (notes.length) { f.space(); for (const n of notes) f.text(n); }
  // What happens next: the generic process, in order. No dates or promises beyond the steps themselves.
  f.h2('What happens next');
  for (const [i, step] of [
    'Sign this proposal to accept the option you chose, at the total shown for that option.',
    'The business confirms the schedule with you and orders the materials for the job.',
    'The crew completes the work in the scope above, keeping the site clean and protected as they go.',
    'Final walkthrough with you, cleanup, and the warranty paperwork for the finished work.',
  ].entries()) f.text(`${i + 1}. ${step}`);
  f.space();
  mark.afterEstimate = ctx.doc.getPageCount();
  if (plan.after.length) { for (const sec of plan.after) await drawText(sec); }
  mark.afterTexts = ctx.doc.getPageCount();
  if (plan.show('terms') || (plan.show('warranty') && view.warranty)) {
    if (plan.show('terms')) { f.h2('Terms'); f.text(view.terms || 'Payment terms are agreed in writing with the business. No payment is collected through this document.'); }
    if (view.warranty && plan.show('warranty')) {
      f.h2('Warranty');
      f.text('Manufacturer / system warranty', { font: ctx.bold });
      f.text(view.warranty);
      f.text('Workmanship warranty', { font: ctx.bold });
      f.text(view.workmanship_warranty || 'Not separately stated in this proposal. Ask the business to confirm its workmanship term in writing before you sign, so both warranties are on record.');
    }
  }
  f.h2('Assumptions and exclusions');
  for (const line of [
    'This proposal is based on the measurement and the conditions that could be seen when it was prepared. Hidden or concealed conditions found during the work may change the scope.',
    'Work that is not listed in the scope above is not included in the totals shown.',
    'Extra work is done only on a written change order approved before that work starts. There are no verbal change orders.',
  ]) f.text(`- ${line}`);
  f.space();
  if (!signed) {
    f.h2('Acceptance');
    f.text('To accept, sign online with the link provided with this proposal, or sign below. Signing accepts the option you chose and the total shown for that option.');
    f.space(6);
    for (const label of ['Signature', 'Printed name', 'Date']) {
      f.need(30);
      f.page.drawLine({ start: { x: M, y: f.y - 12 }, end: { x: M + W * 0.62, y: f.y - 12 }, thickness: 0.6, color: LINE });
      f.page.drawText(clean(label), { x: M + W * 0.65, y: f.y - 12, size: 9, font: ctx.font, color: MUTED });
      f.y -= 30;
    }
  }
  f.space(); f.muted('No online payment: this proposal does not collect a deposit or card details.');
  f.muted(`Appendix: photos and the measurement report, when attached, follow the proposal and are numbered as part of this document. ${view.drive_note || ''}`.trim());
  const slotOf = pdfSlots(plan.list); // L5 RX-w3-27
  const shown = attachments.filter(a => !(slotOf.get(Number(a.id)) && !slotOf.get(Number(a.id)).visible)); // a hidden PDF section leaves its file out
  if (shown.length) { f.space(); f.muted(`Attached documents (${shown.every(a => !slotOf.has(Number(a.id)) || slotOf.get(Number(a.id)).slot === 'end') ? 'after the report' : 'in the order of the sections'}): ${shown.map(a => a.filename).join(', ')}`); }
  if (view.cosigner && !signed) f.muted(`Two signatures are required: the customer signs first, then the co-signer, ${view.cosigner.name}.`);
  if (!signed) await repSignatureBlock(f, ctx, view.rep_signature, b.name); // RX-w3-38: before signing, the representative's signature stands beside the (blank) customer signature
  const more = plan.show('photos') ? photos.slice(1) : [];
  if (more.length && plan.photoPerPage) await drawAlbum(f, ctx, more, plan.photoPerPage); // L3 (RX-w8-08): 1, 2, 4 or 6 images per page
  else if (more.length) {
    f.addPage(); f.h2('Photos');
    for (const [i, ph] of more.entries()) {
      try {
        const img = ph.mime === 'image/png' ? await embedPngSafe(ctx.doc, ph.buffer) : await ctx.doc.embedJpg(ph.buffer);
        const sc = img.scale(Math.min(W / img.width, 300 / img.height));
        f.need(sc.height + 24); f.page.drawImage(img, { x: M, y: f.y - sc.height, width: sc.width, height: sc.height }); f.y -= sc.height + 4;
        f.muted(`Photo ${i + 2}${ph.marked_up ? ' (with markup)' : ''}${ph.caption ? `: ${ph.caption}` : ''}`);
      } catch { /* a bad image never blocks the proposal */ }
    }
  }
  const chosenLine = chosen ? `${chosenParts.length > 1 ? 'Options chosen' : 'Option chosen'}: ${chosen.label}  ·  Total ${money(chosen.total_cents)}` : null;
  if (signed && signature) await signatureBlock(f, ctx, signature, chosenLine);
  if (signed && cosignature) await signatureBlock(f, ctx, cosignature, chosenLine ? `Co-signer  ·  ${chosenLine}` : 'Co-signer', 'Co-signer signature');
  if (signed) await repSignatureBlock(f, ctx, view.rep_signature, b.name); // RX-w3-38
  // Density fix: the footer is NOT stamped here any more. It is stamped once, at the very end, after the
  // measurement report and every attachment are in, so "Page i of n" counts the real pages of the file.
  mark.beforeReport = ctx.doc.getPageCount();
  if (report && plan.show('report')) {
    try { const src = await PDFDocument.load(report); for (const p of await ctx.doc.copyPages(src, src.getPageIndices())) ctx.doc.addPage(p); }
    catch { /* an unreadable report is skipped; the proposal stands on its own */ }
  }
  // L5 RX-w3-27: an attached PDF with a section goes to its slot, in the order of the list; one without (attached before sections existed) goes last.
  // Slots are filled from the back so the page counts taken above stay true. The footer's "Page i of n" counts the proposal's own pages only, as before.
  mark.end = ctx.doc.getPageCount();
  const placed = { front: [], afterEstimate: [], afterTexts: [], beforeReport: [], end: [] };
  const queue = shown.map((a, k) => ({ a, k, info: slotOf.get(Number(a.id)) || null })).sort((x, y) => (x.info ? x.info.index : 1e6 + x.k) - (y.info ? y.info.index : 1e6 + y.k));
  for (const { a, info } of queue) {
    try { const src = await PDFDocument.load(a.bytes, { updateMetadata: false }); placed[info ? info.slot : 'end'].push(...await ctx.doc.copyPages(src, keptPages(src.getPageCount(), a.excluded || []))); } // L3: hidden pages stay out
    catch { /* checked on upload; a file that stopped loading is skipped */ }
  }
  for (const slot of ['end', 'beforeReport', 'afterTexts', 'afterEstimate', 'front']) placed[slot].forEach((pg, k) => ctx.doc.insertPage(mark[slot] + k, pg));
  // Honest pagination: one stamp over the finished file. When an appendix (report or attachments) is present the
  // stamp sits low, clear of the report's own footer; the appendix is part of the same page count.
  f.finish({ low: !!((report && plan.show('report')) || shown.length) });
  return ctx.doc.save({ useObjectStreams: false });
}

// Change order PDF. view = proposals.readChangeOrder() shape.
export async function changeOrderPdf(view, { signed = false, signature = null, at } = {}) {
  const ctx = await newDoc({ title: `Change order ${view.number} - Proposal ${view.proposal_number}`, at });
  const f = new Flow(ctx, `Change order #${view.number} on proposal ${view.proposal_number}${view.business?.name ? `  ·  ${view.business.name}` : ''}`, { imagery: !!view.imagery });
  f.h1(`Change order #${view.number}`);
  f.text(`Proposal ${view.proposal_number} — ${view.option_label}`, { font: ctx.bold });
  f.muted(`${view.business?.name || ''}  ·  Job ${view.job.job_code}  ·  ${view.job.address}`.replace(/^\s*·\s*/, ''));
  f.text(`Prepared for ${view.customer?.name || view.job.customer_name}`);
  if (signed) { f.space(); f.text(`SIGNED ${businessTime(signature?.signed_at || at)} ET`, { font: ctx.bold, color: ACCENT }); }
  f.rule();
  f.text(view.description); f.space();
  const coCols = [{ label: 'Change', w: 0.5, align: 'left' }, { label: 'Qty', w: 0.12, align: 'right' }, { label: 'Unit', w: 0.1, align: 'left' }, { label: 'Unit price', w: 0.14, align: 'right' }, { label: 'Amount', w: 0.14, align: 'right' }];
  const coRow = l => [`${l.description}${l.taxable ? ' (taxable)' : ''}`, String(l.qty), l.unit || '', signedMoney(l.unit_price_cents), signedMoney(l.line_total_cents)];
  const totals = [];
  if (view.grouped) { // RX-w3-19: one block per section, each with its subtotal; sales tax once, on the taxable lines
    for (const g of view.groups) { f.h2(g.tax_rate_bp == null ? g.name : `${g.name} - tax ${(g.tax_rate_bp / 100).toFixed(2)}%`); f.table(coCols, g.lines.map(coRow)); f.space(4); totalsBlock(f, ctx, [[`Subtotal, ${g.name}`, signedMoney(g.subtotal_cents), false]]); f.space(4); }
  } else f.table(coCols, view.lines.map(coRow));
  const taxes = (view.tax_breakdown || [{ rate_bp: view.tax_rate_bp, tax_cents: view.tax_cents }]).filter(t => t.rate_bp || t.tax_cents);
  if (taxes.length) {
    totals.push([view.grouped ? 'All sections' : 'Subtotal', signedMoney(view.subtotal_cents), false]);
    for (const t of taxes) totals.push([`Sales tax (${(t.rate_bp / 100).toFixed(2)}%)`, signedMoney(t.tax_cents), false]);
  }
  f.space();
  totalsBlock(f, ctx, [...totals, ['Signed proposal total', money(view.original_total_cents), false], ['This change order', signedMoney(view.delta_cents), false], ['New total', money(view.new_total_cents), true]]);
  f.space(); f.muted('No online payment: this change order does not collect a deposit or card details.');
  f.muted(view.drive_note || '');
  if (signed && signature) await signatureBlock(f, ctx, signature, `Change order #${view.number}: ${signedMoney(view.delta_cents)}  ·  New total ${money(view.new_total_cents)}`);
  f.finish();
  return ctx.doc.save({ useObjectStreams: false });
}

// Material order PDF (contracts §8). order = orderFor() shape.
// Roofr lane C (RF-09): the order carries its PO number, delivery (mode, address, date, window), point of contact and
// notes to the supplier. order.hide_costs (the customer-safe copy from order.js customerSafe) drops the cost columns and
// totals; the staff copy prints them.
export async function orderPdf(order, { at } = {}) {
  const r = order.record || null; const hide = !!order.hide_costs;
  const po = r?.po_number ? `PO ${r.po_number}` : `Material order - ${order.proposal.number}`;
  const ctx = await newDoc({ title: `${po} - Job ${order.proposal.job_code}`, at });
  const f = new Flow(ctx, `${po}  ·  ${order.proposal.number}  ·  Job ${order.proposal.job_code}`, { imagery: !!order.proposal.imagery });
  f.h1('Material order');
  if (r?.po_number) f.text(`PO number ${r.po_number}`, { font: ctx.bold });
  f.text(`${order.proposal.number} — ${order.proposal.option_label}`, { font: ctx.bold });
  f.muted(`Job ${order.proposal.job_code}  ·  ${order.proposal.customer_name}  ·  ${order.proposal.address}`);
  if (r) {
    f.space(4);
    const pairs = [['Status', r.status_label || r.status], ['Delivery', `${r.delivery_mode_label || r.delivery_mode || ''}${r.delivery_address ? ` — ${r.delivery_address}` : ''}`],
      ['Delivery date', r.delivery_date ? `${r.delivery_date}${r.delivery_window ? ` (${r.delivery_window})` : ''}` : 'not set'],
      ['Point of contact', `${r.contact_name || (r.contact_user_id ? `login #${r.contact_user_id}` : 'not set')}${r.contact_method_label ? ` — ${r.contact_method_label}` : ''}`]];
    for (const [k, v] of pairs) f.text(`${k}: ${v}`, { size: 9 });
    if (r.notes_to_supplier) { f.space(2); f.text('Notes to supplier', { font: ctx.bold, size: 9 }); f.text(r.notes_to_supplier, { size: 9 }); }
    if (r.unwon) f.muted('Made from a proposal that was not won yet: it does not follow later changes to the proposal.');
  }
  f.muted(hide ? 'Quantities as ordered. Costs are not shown on this copy.' : 'Quantities as ordered; unit costs are the catalog costs at send time, before purchase tax. Place the order with the supplier yourself — nothing here orders anything.');
  f.rule();
  const cols = hide
    ? [{ label: 'Item', w: 0.54, align: 'left' }, { label: 'SKU', w: 0.22, align: 'left' }, { label: 'Qty', w: 0.12, align: 'right' }, { label: 'Unit', w: 0.12, align: 'left' }]
    : [{ label: 'Item', w: 0.38, align: 'left' }, { label: 'SKU', w: 0.16, align: 'left' }, { label: 'Qty', w: 0.1, align: 'right' }, { label: 'Unit', w: 0.1, align: 'left' }, { label: 'Unit cost', w: 0.13, align: 'right' }, { label: 'Total', w: 0.13, align: 'right' }];
  for (const g of order.groups) {
    f.h2(g.supplier);
    f.table(cols, g.items.map(i => (hide ? [i.name, i.sku || '', String(i.qty), i.unit || ''] : [i.name, i.sku || '', String(i.qty), i.unit || '', i.unit_cost_cents == null ? 'no cost yet' : money(i.unit_cost_cents), i.total_cents == null ? '' : money(i.total_cents)])));
    if (!hide) { f.space(4); totalsBlock(f, ctx, [[`${g.supplier} subtotal`, money(g.subtotal_cents), false]]); }
    f.space(6);
  }
  if (!hide) {
    const totals = order.totals;
    const hasCharges = !!(totals.purchase_tax_cents || totals.delivery_fee_cents || (r?.purchase_tax_pct && (r.status !== 'invoiced' || r.charges_finalized)));
    const rows = [['Known cost total', money(totals.known_cents), !hasCharges]];
    if (hasCharges) {
      rows.push([`Purchase tax (${r.purchase_tax_pct}%)`, money(totals.purchase_tax_cents), false], ['Delivery fee', money(totals.delivery_fee_cents), false],
        [totals.unknown_items ? 'Total on known costs' : 'Order total', money(totals.total_cents), true]);
    }
    if (totals.unknown_items) rows.push(['Items without a cost', String(totals.unknown_items), false]);
    totalsBlock(f, ctx, rows);
  }
  f.space(); f.muted(order.drive_note || '');
  f.finish();
  return ctx.doc.save({ useObjectStreams: false });
}
// Roofr lane C (RF-10): the work order as the crew lead receives it (src/field/work-orders.js publicView): title,
// instructions and materials note (the Spanish copy when one is cached and the work order asked for it), when, where,
// the customer when show_customer, the items with costs only when show_costs, the attached photo and report counts.
export async function workOrderPdf(v, { at, photos = 0, reports = 0 } = {}) {
  const ctx = await newDoc({ title: `Work order ${v.id} - Job ${v.job_code}`, at });
  const f = new Flow(ctx, `Work order #${v.id}  ·  Job ${v.job_code}${v.business ? `  ·  ${v.business}` : ''}`);
  f.h1(v.lang === 'es' ? 'Orden de trabajo' : 'Work order');
  f.text(`#${v.id} — ${v.title}`, { font: ctx.bold });
  f.muted(`Job ${v.job_code}${v.address ? `  ·  ${v.address}` : ''}  ·  ${v.status_label}`);
  const L = v.lang === 'es' ? { when: 'Cuándo', lead: 'Jefe de cuadrilla', crew: 'Cuadrilla', customer: 'Cliente', instructions: 'Instrucciones', materials: 'Materiales', items: 'Partidas', total: 'Total', none: 'sin fecha' }
    : { when: 'When', lead: 'Crew lead', crew: 'Crew', customer: 'Customer', instructions: 'Instructions', materials: 'Materials', items: 'Items', total: 'Total', none: 'not scheduled' };
  const when = v.start_local ? `${v.start_local.replace('T', ' ')}${v.end_local ? ` – ${v.end_local.replace('T', ' ')}` : ''} ET` : L.none;
  f.text(`${L.when}: ${when}`, { size: 9 });
  if (v.crew_lead) f.text(`${L.lead}: ${v.crew_lead.name}`, { size: 9 });
  if (v.crew_name) f.text(`${L.crew}: ${v.crew_name}`, { size: 9 });
  if (v.customer) f.text(`${L.customer}: ${v.customer.name}${v.customer.phone ? `  ·  ${v.customer.phone}` : ''}`, { size: 9 });
  if (v.machine) f.muted(v.lang === 'es' ? 'Traducido automáticamente (IA). Confirme los detalles importantes con la oficina.' : 'Machine-translated (AI). Confirm anything important with the office.');
  f.rule();
  if (v.instructions) { f.h2(L.instructions); f.text(v.instructions); }
  if (v.materials_note) { f.h2(L.materials); f.text(v.materials_note); }
  if (v.items.length) {
    f.h2(L.items);
    const cols = v.show_costs
      ? [{ label: 'Type', w: 0.12, align: 'left' }, { label: 'Item', w: 0.4, align: 'left' }, { label: 'Qty', w: 0.1, align: 'right' }, { label: 'Unit', w: 0.1, align: 'left' }, { label: 'Unit cost', w: 0.14, align: 'right' }, { label: 'Total', w: 0.14, align: 'right' }]
      : [{ label: 'Type', w: 0.16, align: 'left' }, { label: 'Item', w: 0.6, align: 'left' }, { label: 'Qty', w: 0.12, align: 'right' }, { label: 'Unit', w: 0.12, align: 'left' }];
    f.table(cols, v.items.map(i => { const name = i.details ? `${i.name} — ${i.details}` : i.name; return v.show_costs ? [i.type_label, name, String(i.qty), i.unit, i.unit_cost_cents == null ? '' : money(i.unit_cost_cents), money(i.total_cents || 0)] : [i.type_label, name, String(i.qty), i.unit]; }));
    if (v.show_costs) { f.space(4); totalsBlock(f, ctx, [[L.total, money(v.total_cents || 0), true]]); }
  }
  if (photos || reports) { f.space(); f.muted(`${photos ? `${photos} photo${photos === 1 ? '' : 's'}` : ''}${photos && reports ? ' · ' : ''}${reports ? `${reports} measurement report${reports === 1 ? '' : 's'}` : ''} attached — open them from the link.`); }
  f.finish();
  return ctx.doc.save({ useObjectStreams: false });
}
