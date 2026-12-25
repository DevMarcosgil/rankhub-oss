// The private, itemized Field export. CRM owns the letterhead and footer.
// Field owns every line and claim amount. No new document, payout or public link.
import { rgb } from '@cantoo/pdf-lib';
import { beginBrandedPdf } from '../crm/invoice-pdf.js';
import { dollars } from '../books/charts.js';
import { estimateTotalLines } from './estimate-xlsx.js';
import { wrap } from './pdf.js';

const left = 54, right = 558, width = right - left;
const ink = rgb(0.09, 0.1, 0.12), muted = rgb(0.36, 0.39, 0.45), line = rgb(0.84, 0.86, 0.89);
function cents(value) {
  if (!/^-?\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
    throw new Error('Estimate requires exact integer cents');
  }
  return Number(value);
}
function amount(value) {
  const c = cents(value);
  return (c < 0 ? '-$' : '$') + dollars(Math.abs(c));
}
function dateStr(value) {
  const day = value instanceof Date ? value.toISOString() : String(value || '');
  return /^\d{4}-\d\d-\d\d/.test(day) ? day.slice(0, 10) : '';
}

// Break an unspaced catalogue identifier too. No truncated scope or overlap with prices.
function lines(font, size, value, maxWidth) {
  const result = [];
  for (let rest of wrap(font, size, value, maxWidth)) {
    while (font.widthOfTextAtSize(rest, size) > maxWidth) {
      let end = 1;
      while (end < rest.length && font.widthOfTextAtSize(rest.slice(0, end + 1), size) <= maxWidth) end++;
      result.push(rest.slice(0, end));
      rest = rest.slice(end);
    }
    result.push(rest);
  }
  return result;
}

export async function brandedFieldEstimate({ estimate, job, insurance, items = [], adjustments = [], totals }, brand) {
  for (const key of ['rcv_cents', 'depreciation_cents', 'acv_cents', 'deductible_cents', 'net_claim_cents']) cents(totals?.[key]);
  for (const [key, value] of Object.entries(totals)) if (key.endsWith('_cents') && value != null) cents(value);
  for (const tax of totals.taxes || []) cents(tax.amount_cents);
  const day = dateStr(estimate.created_at);
  const f = await beginBrandedPdf({
    brand: { ...brand, tax_id: '' }, label: 'Estimate', number: '#' + estimate.id,
    at: day ? new Date(day + 'T12:00:00Z') : new Date(0),
  });
  const { font, bold, brand: accent, doc } = f.ctx;
  if (font.widthOfTextAtSize(f.footer, 8) + f.footer.length * 0.3 > width) f.footer = brand.name;
  f.footer = lines(font, 8, f.footer, width - 45)[0];
  const draw = (s, x, size = 9, face = font, color = ink, alignRight = false, max = width) => {
    const text = String(s);
    const w = face.widthOfTextAtSize(text, size);
    if (w > max) size *= max / w;
    f.page.drawText(text, { x: alignRight ? x - face.widthOfTextAtSize(text, size) : x, y: f.y - size, font: face, size, color });
  };
  const rule = () => f.page.drawLine({ start: { x: left, y: f.y }, end: { x: right, y: f.y }, thickness: 0.5, color: line });
  const heading = (name) => { f.need(74); f.section(name); };
  const paragraph = (text, face = font, size = 10, color = ink) => {
    for (const row of lines(face, size, text, width)) {
      f.need(size + 4);
      draw(row, left, size, face, color);
      f.y -= size + 4;
    }
  };

  paragraph(estimate.name || 'Estimate', bold, 14, accent);
  paragraph(['Itemized estimate #' + estimate.id, estimate.revision != null && 'Revision ' + estimate.revision,
    day && 'Created ' + day, job?.job_code && 'Job ' + job.job_code].filter(Boolean).join('  ·  '), font, 9, muted);
  if (job?.customer_name) paragraph(job.customer_name, bold);
  if (job?.address) paragraph(job.address);
  const loss = dateStr(insurance?.date_of_loss);
  const claim = [insurance?.carrier, insurance?.claim_number && 'Claim ' + insurance.claim_number,
    loss && 'Loss date ' + loss].filter(Boolean);
  if (claim.length) paragraph(claim.join('  ·  '), font, 9, muted);

  const gridHeader = () => {
    heading('Line items');
    draw('Description', left, 9, bold);
    draw('Qty', 320, 9, bold, ink, true);
    draw('Unit', 330, 9, bold);
    draw('Unit price', 449, 9, bold, ink, true);
    draw('Total', right, 9, bold, ink, true);
    f.y -= 16;
    rule();
    f.y -= 5;
  };
  const reserve = (height) => {
    const page = f.page;
    f.need(height);
    if (page !== f.page) gridHeader();
  };
  const group = (s) => {
    for (const row of lines(bold, 10, s, width)) {
      reserve(40);
      draw(row, left, 10, bold, accent);
      f.y -= 16;
    }
  };
  const row = (description, item, adjustment = false) => {
    const descriptionLines = lines(font, 9, description, item ? 205 : width);
    // Keep normal rows together. Very long scope items can flow onto another page.
    reserve(Math.min(550, descriptionLines.length * 12 + 6));
    let first = true;
    for (const part of descriptionLines) {
      reserve(18);
      draw(part, left);
      if (first && item) {
        if (!adjustment) {
          draw(item.quantity ?? '', 320, 9, font, ink, true, 53);
          draw(lines(font, 9, item.unit || '', 90)[0], 330, 9, font, muted, false, 32);
          draw(amount(item.unit_price_cents), 449, 9, font, ink, true, 81);
        }
        draw(amount(item.total_cents), right, 9, bold, ink, true, 102);
      }
      f.y -= 12;
      first = false;
    }
    f.y -= 5;
  };
  const groups = new Map();
  for (const item of items) {
    // Notes are internal. Only explicitly printable comments belong on the paper.
    if (item.kind === 'note') continue;
    const area = item.area || 'Estimate';
    if (!groups.has(area)) groups.set(area, []);
    groups.get(area).push(item);
  }
  if (groups.size || adjustments.length) { f.need(99); gridHeader(); }
  for (const [area, entries] of groups) {
    group(area);
    for (const item of entries) {
      if (item.kind === 'title') group(item.description || '');
      else row(item.description || '', item.kind && item.kind !== 'item' ? null : item);
    }
  }
  if (adjustments.length) {
    group('Minimum charge adjustments');
    for (const a of adjustments) row(a.description || a.group || 'Adjustment', a, true);
  }
  const rows = estimateTotalLines(totals);
  const height = rows.length * 15 + 65;
  if (height < 640) f.need(height);
  heading('Claim totals');
  for (const [key, value] of rows) {
    const strong = ['Replacement cost (RCV)', 'Actual cash value (ACV)', 'Net claim'].includes(key);
    const last = key === 'Net claim';
    const face = strong ? bold : font;
    const color = strong ? accent : ink;
    const size = last ? 13 : 9;
    const parts = lines(face, size, key, 270);
    const old = f.page;
    f.need(parts.length * 15 + (last ? 12 : 0));
    if (old !== f.page) heading('Claim totals continued');
    if (last) { rule(); f.y -= 6; }
    for (const [index, part] of parts.entries()) {
      draw(part, left + 80, size, face, color);
      if (index === 0) draw(amount(value), right, size, face, color, true, 148);
      f.y -= 15;
    }
    if (last) f.y -= 6;
  }
  const layout = estimate.layout || {};
  const comments = String(layout.comments || '').trim();
  if ([true, 1, '1'].includes(layout.print_comments) && comments) {
    heading('Comments');
    paragraph(comments);
  }
  if (arguments[0]?.compare?.summary) {
    const cmp = arguments[0].compare;
    heading('Supplement comparison');
    paragraph(`Compared against ${cmp.base_estimate?.name || 'Baseline'} (#${cmp.base_estimate?.id || ''}): RCV delta ${amount(cmp.summary.delta_rcv_cents)}, Net claim delta ${amount(cmp.summary.delta_net_claim_cents)} (+${cmp.counts.added} added, ${cmp.counts.changed} changed, -${cmp.counts.removed} removed).`, font, 9, muted);
    for (const r of (cmp.rows || []).slice(0, 60)) {
      paragraph(`[${r.status.toUpperCase()}] ${r.area ? `${r.area}: ` : ''}${r.description} (${amount(r.delta_rcv_cents)})`, font, 9, ink);
    }
  }
  f.finish();
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
