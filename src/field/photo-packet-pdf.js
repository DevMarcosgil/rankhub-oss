// src/field/photo-packet-pdf.js - the photo packet as a PDF, pure (no database): a cover with the job and claim facts and each floor
// plan with numbered rooms, then one section per room: the plan with that room shaded, its size, its doors and windows, and its photos
// (two across, with stage, date taken and caption). Standard fonts only. Every number comes from the model the caller built.
// Model: { title, estimate: {name}, job: {job_code, customer_name, address}, insurance: {carrier, claim_number, date_of_loss}|null, at: Date,
//          plans: [{ name, rooms: [{ number, vertices: [[x,y] ft] }] }],
//          rooms: [{ number, name, plan_index|null, vertices|null, floor_sf, perimeter_ft, height_ft, doors, windows, openings,
//                    photos: [{ jpeg: Buffer, stage, taken_at, caption }] }] }
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { winAnsi } from './pdf.js';

const W = 612; const H = 792; const M = 36;
const BLACK = rgb(0, 0, 0); const GREY = rgb(0.38, 0.38, 0.38); const LINE = rgb(0.2, 0.2, 0.2); const SHADE = rgb(0.80, 0.86, 0.95); const FAINT = rgb(0.93, 0.93, 0.93);
const STAGE = { before: 'Before', during: 'During', after: 'After', damage: 'Damage', materials: 'Materials', other: '' };
const ft = (n) => { const v = Number(n); if (!Number.isFinite(v) || v <= 0) return ''; const i = Math.round(v * 12); return `${Math.floor(i / 12)}' ${i % 12}"`; };
const sf = (n) => (Number.isFinite(Number(n)) && Number(n) > 0 ? `${Math.round(Number(n) * 100) / 100} sq ft` : '');
const day = (d) => { if (!d) return ''; const t = d instanceof Date ? d : new Date(String(d).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(d)) ? '' : 'Z')); return Number.isNaN(t.getTime()) ? '' : t.toISOString().slice(0, 10); };

// Fit drawings (lists of polygons in feet, y down) into a box; returns a mapper to PDF points (y up).
export function fitter(polys, box) {
  const pts = polys.flat();
  if (!pts.length) return null;
  const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1]);
  const x0 = Math.min(...xs); const y0 = Math.min(...ys); const w = Math.max(...xs) - x0 || 1; const h = Math.max(...ys) - y0 || 1;
  const s = Math.min(box.w / w, box.h / h);
  const ox = box.x + (box.w - w * s) / 2; const oy = box.y + box.h - (box.h - h * s) / 2;
  return (p) => [ox + (p[0] - x0) * s, oy - (p[1] - y0) * s];
}
export const svgPath = (pts) => pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(2)},${(H - p[1]).toFixed(2)}`).join(' ') + ' Z';
export function centroid(v) {
  let a = 0; let cx = 0; let cy = 0;
  for (let i = 0; i < v.length; i++) { const p = v[i]; const q = v[(i + 1) % v.length]; const c = p[0] * q[1] - q[0] * p[1]; a += c; cx += (p[0] + q[0]) * c; cy += (p[1] + q[1]) * c; }
  if (!a) return [v.reduce((s, p) => s + p[0], 0) / v.length, v.reduce((s, p) => s + p[1], 0) / v.length];
  return [cx / (3 * a), cy / (3 * a)];
}

export async function photoPacketPdf(model) {
  const at = model.at instanceof Date && !Number.isNaN(model.at.getTime()) ? model.at : new Date(Date.UTC(2026, 0, 1));
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle(winAnsi(model.title || 'Photo packet')); doc.setProducer('RankHub'); doc.setCreator('RankHub Field');
  doc.setCreationDate(at); doc.setModificationDate(at);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const pages = [];
  let page; let y;
  const newPage = () => { page = doc.addPage([W, H]); pages.push(page); y = H - M; };
  const text = (s, x, size, face = font, color = BLACK) => page.drawText(winAnsi(s), { x, y, size, font: face, color });
  const fit = (s, size, face, maxW) => { const t = winAnsi(s); if (face.widthOfTextAtSize(t, size) <= maxW) return t; let n = t.length; while (n > 1 && face.widthOfTextAtSize(`${t.slice(0, n)}...`, size) > maxW) n -= 1; return `${t.slice(0, n)}...`; };
  const drawPlan = (rooms, box, { shade = null, numbers = true } = {}) => {
    const map = fitter(rooms.map((r) => r.vertices), box);
    if (!map) return;
    for (const r of rooms) {
      const pts = r.vertices.map(map);
      page.drawSvgPath(svgPath(pts), { x: 0, y: H, color: shade != null && r.number === shade ? SHADE : undefined, borderColor: LINE, borderWidth: 0.8 });
      if (numbers) { const c = map(centroid(r.vertices)); const label = String(r.number); const sz = 9; page.drawText(label, { x: c[0] - bold.widthOfTextAtSize(label, sz) / 2, y: c[1] - sz / 3, size: sz, font: bold, color: BLACK }); }
    }
  };

  // ---------- cover ----------
  newPage();
  text(model.title || 'Photo packet', M, 20, bold); y -= 24;
  const job = model.job || {}; const ins = model.insurance || null;
  const facts = [
    ['Estimate', model.estimate?.name], ['Job', [job.job_code, job.customer_name].filter(Boolean).join('  ·  ')], ['Address', job.address],
    ...(ins ? [['Carrier', ins.carrier], ['Claim number', ins.claim_number], ['Date of loss', day(ins.date_of_loss)]] : []),
    ['Prepared', day(at)], ['Rooms', String(model.rooms.length)], ['Photos', String(model.rooms.reduce((n, r) => n + r.photos.length, 0))],
  ].filter(([, v]) => v);
  for (const [k, v] of facts) { text(k, M, 10, bold, GREY); text(fit(v, 10, font, W - M - 140), M + 100, 10); y -= 15; }
  y -= 10;
  for (const plan of model.plans) {
    if (!plan.rooms.length) continue;
    const boxH = 300;
    if (y - boxH - 40 < M) newPage();
    text(plan.name || 'Floor plan', M, 12, bold); y -= 10;
    page.drawRectangle({ x: M, y: y - boxH, width: W - 2 * M, height: boxH, color: FAINT });
    drawPlan(plan.rooms, { x: M + 12, y: y - boxH + 12, w: W - 2 * M - 24, h: boxH - 24 });
    y -= boxH + 14;
    const legend = plan.rooms.map((r) => `${r.number}. ${model.rooms.find((x) => x.number === r.number)?.name || ''}`).join('    ');
    for (let i = 0; i < legend.length; i += 110) { text(legend.slice(i, i + 110), M, 8.5, font, GREY); y -= 11; }
    y -= 10;
  }
  if (!model.plans.some((p) => p.rooms.length)) { text('No floor plan is drawn on this estimate.', M, 10, font, GREY); y -= 14; }

  // ---------- one section per room ----------
  const CELL_W = (W - 2 * M - 16) / 2; const IMG_H = 190; const CELL_H = IMG_H + 34;
  for (const r of model.rooms) {
    newPage();
    text(`${r.number}. ${r.name}`, M, 15, bold); y -= 8;
    const plan = r.plan_index != null ? model.plans[r.plan_index] : null;
    const topY = y;
    if (plan && plan.rooms.length) {
      page.drawRectangle({ x: M, y: topY - 150, width: 220, height: 150, color: FAINT });
      drawPlan(plan.rooms, { x: M + 8, y: topY - 142, w: 204, h: 134 }, { shade: r.number, numbers: false });
    }
    let fy = topY - 14; const fx = plan && plan.rooms.length ? M + 236 : M;
    const line = (k, v) => { if (!v) return; page.drawText(winAnsi(k), { x: fx, y: fy, size: 10, font: bold, color: GREY }); page.drawText(winAnsi(v), { x: fx + 90, y: fy, size: 10, font, color: BLACK }); fy -= 15; };
    if (plan) line('Plan', plan.name || 'Floor plan');
    line('Floor', sf(r.floor_sf)); line('Perimeter', ft(r.perimeter_ft)); line('Ceiling', ft(r.height_ft));
    line('Doors', r.doors ? String(r.doors) : ''); line('Windows', r.windows ? String(r.windows) : ''); line('Openings', r.openings ? String(r.openings) : '');
    line('Photos', String(r.photos.length));
    y = Math.min(fy, plan && plan.rooms.length ? topY - 150 : fy) - 18;
    if (!r.photos.length) { text('No photos are linked to this room yet.', M, 10, font, GREY); continue; }
    for (let i = 0; i < r.photos.length; i += 1) {
      const col = i % 2;
      if (col === 0 && y - CELL_H < M + 14) { newPage(); text(`${r.number}. ${r.name} (continued)`, M, 11, bold, GREY); y -= 18; }
      const p = r.photos[i]; const x = M + col * (CELL_W + 16);
      let img = null;
      try { img = await doc.embedJpg(p.jpeg); } catch { img = null; }
      if (img) {
        const s = Math.min(CELL_W / img.width, IMG_H / img.height); const w = img.width * s; const h = img.height * s;
        page.drawImage(img, { x: x + (CELL_W - w) / 2, y: y - IMG_H + (IMG_H - h) / 2, width: w, height: h });
      } else page.drawRectangle({ x, y: y - IMG_H, width: CELL_W, height: IMG_H, color: FAINT });
      const meta = [STAGE[p.stage] || '', day(p.taken_at) ? `taken ${day(p.taken_at)}` : ''].filter(Boolean).join('  ·  ');
      page.drawText(fit(`${i + 1}. ${meta}`, 8.5, bold, CELL_W), { x, y: y - IMG_H - 12, size: 8.5, font: bold, color: BLACK });
      if (p.caption) page.drawText(fit(p.caption, 8.5, font, CELL_W), { x, y: y - IMG_H - 24, size: 8.5, font, color: GREY });
      if (col === 1 || i === r.photos.length - 1) y -= CELL_H;
    }
  }
  pages.forEach((p, i) => p.drawText(winAnsi(`${model.estimate?.name || 'Estimate'}  ·  photo packet  ·  ${i + 1} of ${pages.length}`), { x: M, y: 18, size: 8, font, color: GREY }));
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
