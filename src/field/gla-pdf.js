// src/field/gla-pdf.js - the square footage report as a PDF, pure. Page 1: address, the totals (GLA above grade, finished below grade,
// non-living, total drawn) and how they were measured. Then one page per floor: the plan with living rooms shaded and non-living rooms left
// white, and a table of every room with its size, area and whether it counts, plus the floor's sum line. Standard fonts only.
// Model: { estimate: {name}, job: {job_code, customer_name, address}, at: Date, report: glaReport(...) }
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { winAnsi } from './pdf.js';
import { fitter, svgPath, centroid } from './photo-packet-pdf.js';

const W = 612; const H = 792; const M = 36;
const BLACK = rgb(0, 0, 0); const GREY = rgb(0.38, 0.38, 0.38); const LINE = rgb(0.2, 0.2, 0.2); const LIVING = rgb(0.84, 0.92, 0.84); const FAINT = rgb(0.95, 0.95, 0.95);
const ft = (n) => { const i = Math.round(Number(n) * 12); return `${Math.floor(i / 12)}' ${i % 12}"`; };
const sf = (n) => `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} sq ft`;
const day = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : '');
export const GLA_METHOD = (wallIn) => wallIn == null
  ? 'Inside area adds the room floors measured to the inside faces of the walls. Gross living area counts living rooms on above-grade floors. No exterior wall thickness was supplied.'
  : `Inside area adds the room floors. Outside area extends the outlines by the entered exterior wall thickness (${wallIn} in) and counts overlaps once. A wall between a living room and a garage counts with the living side. Gross living area counts living rooms on above-grade floors. Verify exterior dimensions on site.`;

export async function glaPdf(model) {
  const at = model.at instanceof Date && !Number.isNaN(model.at.getTime()) ? model.at : new Date(Date.UTC(2026, 0, 1));
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle('Square footage report'); doc.setProducer('RankHub'); doc.setCreator('RankHub Field');
  doc.setCreationDate(at); doc.setModificationDate(at);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const pages = []; let page; let y;
  const newPage = () => { page = doc.addPage([W, H]); pages.push(page); y = H - M; };
  const text = (s, x, size, face = font, color = BLACK) => page.drawText(winAnsi(s), { x, y, size, font: face, color });
  const wrap = (s, size, maxW) => { const out = []; let line = ''; for (const w of winAnsi(s).split(' ')) { const t = line ? `${line} ${w}` : w; if (font.widthOfTextAtSize(t, size) > maxW && line) { out.push(line); line = w; } else line = t; } if (line) out.push(line); return out; };
  const r = model.report; const job = model.job || {};

  newPage();
  text('Square footage report', M, 20, bold); y -= 22;
  for (const [k, v] of [['Address', job.address], ['Job', [job.job_code, job.customer_name].filter(Boolean).join('  ·  ')], ['Estimate', model.estimate?.name], ['Prepared', day(at)]].filter(([, v]) => v)) { text(k, M, 10, bold, GREY); text(v, M + 90, 10); y -= 15; }
  y -= 12;
  const hasExterior = r.exterior_wall_in != null;
  text(`${r.headline_label}: ${sf(r.headline_sqft)}`, M, 14, bold); y -= 23;
  const cx = [W - M - 200, W - M - 80];
  if (hasExterior) page.drawText('Outside walls', { x: cx[0], y, size: 9, font: bold, color: GREY });
  page.drawText('Inside walls', { x: cx[1], y, size: 9, font: bold, color: GREY }); y -= 16;
  const totals = [['Gross living area (GLA), above grade', r.gla_ext_sf, r.gla_sf, true], ['Finished living area below grade', r.below_living_ext_sf, r.below_living_sf], ['Non-living area (garage, porch, deck and the like)', r.non_living_ext_sf, r.non_living_sf], ['Total', r.total_ext_sf, r.total_sf]];
  for (const [k, ext, inn, strong] of totals) {
    const f = strong ? bold : font;
    text(k, M, 11, f);
    if (hasExterior) page.drawText(sf(ext), { x: cx[0], y, size: 11, font: f });
    page.drawText(sf(inn), { x: cx[1], y, size: 11, font: f }); y -= 18;
  }
  y -= 8;
  for (const f of r.floors) {
    text(`${f.name}${f.below ? '  (below grade)' : ''}`, M, 10, bold);
    const s = hasExterior ? `living ${sf(f.ext_living_sf)}  ·  non-living ${sf(f.ext_non_living_sf)} (outside walls)` : `living ${sf(f.living_sf)}  ·  non-living ${sf(f.non_living_sf)} (inside walls)`;
    page.drawText(winAnsi(s), { x: W - M - font.widthOfTextAtSize(s, 10), y, size: 10, font }); y -= 15;
  }
  y -= 14;
  text('How this was measured', M, 10, bold); y -= 13;
  for (const l of wrap(GLA_METHOD(r.exterior_wall_in), 9, W - 2 * M)) { text(l, M, 9, font, GREY); y -= 12; }

  for (const f of r.floors) {
    newPage();
    text(`${f.name}${f.below ? '  (below grade)' : ''}`, M, 15, bold); y -= 10;
    const boxH = 300;
    page.drawRectangle({ x: M, y: y - boxH, width: W - 2 * M, height: boxH, color: FAINT });
    const map = fitter(f.rooms.map((x) => x.vertices), { x: M + 12, y: y - boxH + 12, w: W - 2 * M - 24, h: boxH - 24 });
    if (map) f.rooms.forEach((room, i) => {
      page.drawSvgPath(svgPath(room.vertices.map(map)), { x: 0, y: H, color: room.living ? LIVING : rgb(1, 1, 1), borderColor: LINE, borderWidth: 0.8 });
      const c = map(centroid(room.vertices)); const label = String(i + 1);
      page.drawText(label, { x: c[0] - bold.widthOfTextAtSize(label, 9) / 2, y: c[1] - 3, size: 9, font: bold, color: BLACK });
    });
    y -= boxH + 10;
    text('Shaded = counted as living area.', M, 8.5, font, GREY); y -= 18;
    const cols = [M, M + 24, M + 230, M + 360, M + 460];
    text('#', cols[0], 9, bold); text('Room', cols[1], 9, bold); text('Size', cols[2], 9, bold); text('Area', cols[3], 9, bold); text('Living?', cols[4], 9, bold); y -= 6;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.5, color: GREY }); y -= 12;
    f.rooms.forEach((room, i) => {
      if (y < M + 40) { newPage(); text(`${f.name} (continued)`, M, 11, bold, GREY); y -= 18; }
      text(String(i + 1), cols[0], 9); text(winAnsi(room.name).slice(0, 36), cols[1], 9);
      text(room.size ? `${ft(room.size[0])} x ${ft(room.size[1])}` : `${room.corners}-sided, ${ft(room.perimeter_ft)} around`, cols[2], 9);
      text(sf(room.area_sf), cols[3], 9); text(room.living ? 'Yes' : 'No', cols[4], 9); y -= 13;
    });
    y -= 4; page.drawLine({ start: { x: M, y: y + 8 }, end: { x: W - M, y: y + 8 }, thickness: 0.5, color: GREY });
    const live = f.rooms.filter((x) => x.living).map((x) => x.area_sf);
    text(`Living: ${live.length ? live.map((n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })).join(' + ') : '0'} = ${sf(f.living_sf)}`.slice(0, 120), M, 9, bold); y -= 13;
    text(`Non-living: ${sf(f.non_living_sf)}   Floor total: ${sf(f.total_sf)}`, M, 9, font, GREY);
    if (hasExterior) { y -= 13; text(`To the outside of the walls (${r.exterior_wall_in} in): living ${sf(f.ext_living_sf)}, non-living ${sf(f.ext_non_living_sf)}, floor total ${sf(f.ext_total_sf)}`, M, 9, bold); }
  }
  pages.forEach((p, i) => p.drawText(winAnsi(`${job.address || model.estimate?.name || ''}  ·  square footage report  ·  ${i + 1} of ${pages.length}`), { x: M, y: 18, size: 8, font, color: GREY }));
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
