// The estimate as a PDF: the line grid (grouped by area) and the totals block. Server-drawn, same figures the page shows.
// Standard fonts only. No price is invented here; every cent comes from the estimate the caller already computed.
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { winAnsi } from './pdf.js';
import { fitDocumentText } from './document-brand-header.js';
import { estimateTotalLines } from './estimate-xlsx.js';

const PAGE_W = 612, PAGE_H = 792, MARGIN = 36;
const BLACK = rgb(0, 0, 0), GREY = rgb(0.35, 0.35, 0.35);
const usd = (c) => `${Number(c) < 0 ? '-' : ''}$${(Math.abs(Number(c) || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export async function estimatePdf(input, { brand } = {}) {
  if (brand) {
    const { brandedFieldEstimate } = await import('./estimate-brand.js');
    return brandedFieldEstimate(input, brand);
  }
  const { estimate, job, items = [], adjustments = [], totals } = input;
  const doc = await PDFDocument.create();
  doc.setCreationDate(new Date(0)); doc.setModificationDate(new Date(0));
  doc.setProducer('RankHub'); doc.setCreator('RankHub Field');
  doc.setTitle(winAnsi(estimate?.name || 'Estimate'));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let page = doc.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - MARGIN;
  const pages = [page];
  const next = () => { page = doc.addPage([PAGE_W, PAGE_H]); pages.push(page); y = PAGE_H - MARGIN; };
  const need = (h) => { if (y - h < MARGIN) next(); };
  const text = (s, x, size, face, color = BLACK) => page.drawText(winAnsi(s), { x, y, size, font: face, color });
  const rule = () => { page.drawLine({ start: { x: MARGIN, y: y + 3 }, end: { x: PAGE_W - MARGIN, y: y + 3 }, thickness: 0.4, color: GREY }); };

  const width = PAGE_W - 2 * MARGIN;
  need(36);
  text(fitDocumentText(bold, estimate?.name || 'Estimate', 16, width), MARGIN, 16, bold); y -= 18;
  const sub = [job?.job_code, job?.customer_name, estimate?.kind, estimate?.status].filter(Boolean).join('  ·  ');
  text(fitDocumentText(font, sub || 'Estimate', 9, width), MARGIN, 9, font, GREY); y -= 16;
  if (job?.address) { text(fitDocumentText(font, `Project location: ${job.address}`, 9, width), MARGIN, 9, font, GREY); y -= 16; }

  const cols = [MARGIN, 280, 330, 370, 430, 500];
  const head = () => { need(16); text('Description', cols[0], 8, bold); text('Qty', cols[1], 8, bold); text('Unit', cols[2], 8, bold); text('Unit price', cols[3], 8, bold); text('Total', cols[4], 8, bold); y -= 12; rule(); y -= 10; };
  head();
  const byArea = new Map();
  for (const line of items) {
    const key = line.area || 'Estimate';
    byArea.set(key, [...(byArea.get(key) || []), line]);
  }
  if (!byArea.size) byArea.set('Estimate', []);
  for (const [area, lines] of byArea) {
    need(28);
    text(fitDocumentText(bold, area, 10, width), MARGIN, 10, bold); y -= 14;
    for (const line of lines) {
      if (y - 14 < MARGIN) { next(); head(); }
      const desc = line.kind && line.kind !== 'item' ? `[${line.kind}] ${line.description || line.note || ''}` : (line.description || '');
      text(fitDocumentText(font, desc, 8, cols[1] - cols[0] - 12), cols[0], 8, font);
      text(String(line.quantity ?? ''), cols[1], 8, font);
      text(String(line.unit || ''), cols[2], 8, font);
      text(usd(line.unit_price_cents), cols[3], 8, font);
      text(usd(line.total_cents), cols[4], 8, font);
      y -= 12;
    }
  }
  if (adjustments.length) {
    need(28); text('Minimum charge adjustments', MARGIN, 10, bold); y -= 14;
    for (const a of adjustments) { need(14); text(fitDocumentText(font, a.description || a.group || 'Adjustment', 8, cols[1] - cols[0] - 12), cols[0], 8, font); text(usd(a.total_cents), cols[4], 8, font); y -= 12; }
  }
  y -= 8; need(220); text('Totals', MARGIN, 12, bold); y -= 16;
  for (const [label, value] of estimateTotalLines(totals)) { need(14); text(label, MARGIN, 9, font); text(usd(value), 460, 9, label === 'Net claim' ? bold : font); y -= 13; }
  const lay = estimate?.layout || {};
  const comments = String(lay.comments || '').trim();
  if ((lay.print_comments === true || lay.print_comments === 1 || lay.print_comments === '1') && comments) {
    y -= 8; need(36); text('Comments', MARGIN, 12, bold); y -= 16;
    for (const line of comments.split(/\r?\n/)) { need(14); text(line.slice(0, 90), MARGIN, 9, font); y -= 12; }
  }
  if (input.compare && input.compare.summary) {
    const cmp = input.compare;
    y -= 8; need(64);
    text(`Supplement comparison vs ${cmp.base_estimate?.name || 'Baseline'} (#${cmp.base_estimate?.id || ''})`, MARGIN, 11, bold); y -= 15;
    text(`RCV delta: ${usd(cmp.summary.delta_rcv_cents)}  ·  Net claim delta: ${usd(cmp.summary.delta_net_claim_cents)}  ·  +${cmp.counts.added} added / ${cmp.counts.changed} changed / -${cmp.counts.removed} removed`, MARGIN, 9, font); y -= 14;
    for (const r of (cmp.rows || []).slice(0, 60)) {
      need(13);
      text(fitDocumentText(font, `[${r.status.toUpperCase()}] ${r.area ? `${r.area}: ` : ''}${r.description}`, 8, 390), MARGIN, 8, font);
      text(usd(r.delta_rcv_cents), 460, 8, font);
      y -= 12;
    }
  }
  pages.forEach((p, i) => p.drawText(fitDocumentText(font, `${estimate?.name || 'Estimate'}  ·  ${i + 1} of ${pages.length}`, 8, width), { x: MARGIN, y: 20, size: 8, font, color: GREY }));
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
