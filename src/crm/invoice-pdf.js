// src/crm/invoice-pdf.js — server-built PDFs for estimates, invoices and credit memos (r11 CRM track, BQ-04, 2026-10-05;
// company header like our bid PDFs, branded documents 2026-10-05).
// Drawn with @cantoo/pdf-lib (MIT, already a dependency) on the shared Flow cursor in src/field/pdf.js, from the same
// document view the public /d/<token> page shows (src/crm/payments.js documentView) plus the company it belongs to
// (src/crm/doc-brand.js documentBrand). Layout: a thick rule in the brand colour (navy by default) across the top; the
// company name in spaced serif capitals with its contact lines (name, phone, email, website, address — each only when
// the project's payment settings have it); the document type large and light on the right; BILLED TO with the customer
// and, for a job's document, the project location; a label/value block (number, dates, project, job — never the
// document's status); PROJECT OVERVIEW (the notes) when there are any; LINE ITEMS (header repeats on every page); the totals under a
// rule with TOTAL large; TERMS AND CONDITIONS (the document's terms, who checks are payable to, the no-online-payment
// note); a centred grey footer with the company line and "Page i of n" on every page. Every figure is the stored cents.
// Deterministic: the PDF's own dates are the document's issue date, so the same document and brand give the same bytes.
// Nothing here emails anything or takes a payment; online payment stays off.
import { rgb } from '@cantoo/pdf-lib';
import { newDoc, Flow, wrap } from '../field/pdf.js';
import { documentAccent, drawDocumentBrandHeader } from '../field/document-brand-header.js';
import { money, excludedLine } from './payments.js';
import { fallbackBrand, contactLine } from './doc-brand.js';
import { lineColumns } from './invoice-defaults.js'; // roofr-k (333): which columns the customer copy prints
import { translator } from '../i18n.js'; // I18N_ES: document labels in the workspace/person language
import { qrMatrix } from '../field/qr.js';
import { payBoxDecision } from './invoice-pay-box.js';
import { PDFString } from '@cantoo/pdf-lib';

export const KIND_LABEL = { invoice: 'Invoice', estimate: 'Estimate', credit: 'Credit memo' };
const day = (v) => (v == null || v === '' ? '' : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));
const usDay = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(day(v)); return m ? `${Number(m[2])}/${Number(m[3])}/${m[1]}` : ''; };
const qty = (m) => (Number(m) / 1000).toLocaleString('en-US', { maximumFractionDigits: 3 });
// Helvetica / Times are WinAnsi: anything outside it becomes '?' instead of throwing (same rule as src/field/pdf.js).
const clean = (s) => String(s ?? '').replace(/\r/g, '').replace(/\n/g, ' ').replace(/[^\x20-\x7E\xA0-\xFF–—‘’“”•…]/g, '?');

const PAGE_H = 792; const M = 54; const W = 612 - 2 * M;
const INK = rgb(0.09, 0.1, 0.12); const INK2 = rgb(0.25, 0.27, 0.31); const MUTED = rgb(0.42, 0.45, 0.52); const LINE = rgb(0.84, 0.86, 0.89);

// 145 (Marcos 10/07): the file name carries the title, so a renamed draft downloads under its new name:
// "Invoice-INV-0012-Gutter-Replacement.pdf", "Estimate-draft-7-Full-Roof-Replacement.pdf".
export function pdfFilename(doc) {
  const label = (KIND_LABEL[doc.kind] || 'Document').replace(/\s+/g, '-');
  const number = doc.number ? String(doc.number) : `draft-${doc.id}`;
  const title = String(doc.title || '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${[label, number, title].filter(Boolean).join('-').replace(/[^A-Za-z0-9._-]/g, '_')}.pdf`;
}

// The Flow cursor with our page furniture: every page gets the brand rule on top; later pages start under it.
class DocFlow extends Flow {
  addPage() {
    const first = !this.page;
    super.addPage();
    this.page.drawRectangle({ x: M, y: PAGE_H - 40, width: W, height: first ? 5 : 3, color: this.ctx.brand });
    if (!first) this.y = PAGE_H - 62;
    return this.page;
  }
  // Spaced small capitals in the brand colour over a thin rule (LINE ITEMS, TERMS AND CONDITIONS ...).
  section(label) {
    this.need(46);
    this.y -= 14;
    this.page.drawText(clean(label.toUpperCase()), { x: M, y: this.y - 9, size: 9, font: this.ctx.bold, color: this.ctx.brand, characterSpacing: 1.6 });
    this.y -= 15;
    this.page.drawLine({ start: { x: M, y: this.y }, end: { x: M + W, y: this.y }, thickness: 0.6, color: LINE });
    this.y -= 9;
  }
  finish() {
    const pages = this.ctx.doc.getPages();
    const { font } = this.ctx;
    const centred = (p, s, y, size, spacing = 0) => {
      const t = clean(s); const w = font.widthOfTextAtSize(t, size) + spacing * Math.max(t.length - 1, 0);
      p.drawText(t, { x: M + (W - w) / 2, y, size, font, color: MUTED, characterSpacing: spacing });
    };
    pages.forEach((p, i) => {
      p.drawLine({ start: { x: M, y: M - 4 }, end: { x: M + W, y: M - 4 }, thickness: 0.6, color: LINE });
      centred(p, this.footer, M - 17, 8, 0.3);
      centred(p, `${this.pageLabel}  ·  ${this.pageOf ? this.pageOf(i + 1, pages.length) : `Page ${i + 1} of ${pages.length}`}`, M - 29, 7.5);
    });
  }
}

// Cut a string to fit a width, ending in "..." when it was cut.
function fit(font, s, size, width) {
  let t = clean(s); if (font.widthOfTextAtSize(t, size) <= width) return t;
  while (t.length > 1 && font.widthOfTextAtSize(`${t}...`, size) > width) t = t.slice(0, -1);
  return `${t}...`;
}

// "Pay online": a framed box with the link as a clickable annotation and the same address as a QR code of vector squares.
function drawPayBox(f, url) {
  const m = qrMatrix(url); const n = m.length; const cell = 2.6; const quiet = 4; const side = (n + quiet * 2) * cell; const h = Math.max(side + 16, 96);
  f.need(h + 10);
  const { font, bold } = f.ctx; const p = f.page; const top = f.y; const bottom = top - h;
  p.drawRectangle({ x: M, y: bottom, width: W, height: h, borderColor: f.ctx.brand, borderWidth: 1, color: rgb(1, 1, 1) });
  const qx = M + W - side - 8; const qy = bottom + (h - side) / 2;
  p.drawRectangle({ x: qx, y: qy, width: side, height: side, color: rgb(1, 1, 1) });
  m.forEach((row, r) => row.forEach((on, c) => { if (on) p.drawRectangle({ x: qx + (c + quiet) * cell, y: qy + side - (r + quiet + 1) * cell, width: cell, height: cell, color: rgb(0, 0, 0) }); }));
  const tx = M + 14; const tw = W - side - 36;
  const t = f.ctx.t || ((x) => x);
  p.drawText(clean(t('PAY ONLINE')), { x: tx, y: top - 22, size: 11, font: bold, color: f.ctx.brand, characterSpacing: 1.4 });
  p.drawText(clean(t('Scan to pay by card or bank')), { x: tx, y: top - 38, size: 10, font, color: INK });
  let y = top - 54;
  const ls = Math.min(8.5, (8.5 * tw) / font.widthOfTextAtSize(url, 8.5)); // one line, shrunk to fit the box
  const linkTop = y + 8;
  p.drawText(url, { x: tx, y, size: ls, font, color: ctxLink }); y -= 11;
  const ctx = f.ctx.doc.context;
  const annot = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [tx, y + 8, tx + tw, linkTop], Border: [0, 0, 0], A: { Type: 'Action', S: 'URI', URI: PDFString.of(url) } }));
  p.node.addAnnot(annot);
  f.y = bottom - 12;
}
const ctxLink = rgb(0.1, 0.25, 0.6);

// Shared letterhead, bounded logo decoder and numbered page furniture.
// Callers own the body and its amounts. This never creates a CRM record.
export async function beginBrandedPdf({ brand, label, number, at, pageOf = null }) {
  const L = brand.labels || {};
  const ctx = await newDoc({ title: `${label} ${number}`, at });
  ctx.brand = documentAccent(brand.color);
  const contact = contactLine({ ...brand, contact_name: brand.salesperson_name || brand.contact_name, email: brand.contact_email || brand.email });
  const f = new DocFlow(ctx, [brand.name, contact].filter(Boolean).join('  ·  '));
  f.pageLabel = `${label} ${number}`;
  f.pageOf = pageOf; // I18N_ES: "Page i of n" in the document's language when the caller passes one
  const { font, bold } = ctx; const p = f.page;

  // ---- header: shared masthead (logo + company left, document type right) ----
  const masthead = await drawDocumentBrandHeader(ctx, p, { brand, label, x: M, top: PAGE_H - 58, width: W });
  f.y = masthead.bottom;
  return f;
}

// view = payments.readDocument / publicDocument shape; brand = doc-brand.documentBrand(view). Returns a Uint8Array.
// opts.payUrl: the public pay URL when online payment is ready (src/crm/invoice-pay-box.js invoicePayUrl); without it the paper is as before.
export async function documentPdf(view, brand = fallbackBrand(view), opts = {}) {
  const L = brand.labels || {}; // W6.1 D-A6-026: the words this project chose for the paper
  // I18N_ES: with no project-chosen words, the labels resolve through the catalog in opts.lang (the person's
  // language on the staff export, the workspace's on the public link). Project-chosen labels always win.
  const t = translator(opts.lang === 'es' ? 'es' : 'en');
  const label = L[view.kind] || t(KIND_LABEL[view.kind] || 'Document');
  const number = view.number || `#${view.id}`;
  const at = view.issue_date ? new Date(`${day(view.issue_date)}T12:00:00Z`) : new Date(0);
  const customer = view.snapshot?.customer || view.contact || {};
  const f = await beginBrandedPdf({ brand, label, number, at, pageOf: opts.lang === 'es' ? (i, n) => t('Page {i} of {n}', { i, n }) : null });
  f.ctx.t = t;
  const { ctx, page: p } = f;
  const { font, bold } = ctx;

  // ---- BILLED TO (left) and the label/value block (right) ----
  const startY = f.y; let ly = startY;
  p.drawText(clean((L.billed_to || t('Billed to')).toUpperCase()), { x: M, y: ly - 7, size: 7.5, font, color: MUTED, characterSpacing: 1.5 }); ly -= 22;
  const colW = W * 0.5;
  p.drawText(fit(bold, customer.name || '', 12, colW), { x: M, y: ly, size: 12, font: bold, color: INK }); ly -= 15;
  const lines = [customer.company, [customer.email, customer.phone].filter(Boolean).join('  ·  '), customer.tax_id ? `${L.tax_id || t('Tax ID')}: ${customer.tax_id}` : '', brand.job?.address ? `${t('Project Location:')} ${brand.job.address}` : ''].filter(Boolean);
  for (const s of lines) for (const l of wrap(font, 9.5, s, colW)) { p.drawText(l, { x: M, y: ly, size: 9.5, font, color: INK2 }); ly -= 13; }
  const meta = [[t('{label} No.', { label }), number], [t('{label} Date', { label }), usDay(view.issue_date)], view.kind === 'invoice' && view.due_date ? [L.due_date || t('Due Date'), usDay(view.due_date)] : null,
    view.title ? [t('Project'), view.title] : null, brand.job?.code ? [t('Job'), brand.job.code] : null].filter((r) => r && r[1]);
  let ry = startY - 8; const labelRight = M + W * 0.7; const valueW = W * 0.28;
  for (const [k, v] of meta) {
    p.drawText(clean(k), { x: labelRight - font.widthOfTextAtSize(clean(k), 9.5), y: ry - 2, size: 9.5, font, color: MUTED });
    const t = fit(bold, v, 9.5, valueW);
    p.drawText(t, { x: M + W - bold.widthOfTextAtSize(t, 9.5), y: ry - 2, size: 9.5, font: bold, color: INK });
    ry -= 15;
  }
  f.y = Math.min(ly, ry) - 8;

  // ---- PROJECT OVERVIEW ----
  if (view.notes) { f.section(t('Project overview')); f.text(view.notes, { size: 10, color: INK2, gap: 4 }); }
  // ---- SCOPE OF WORK (145): bullets with the heading in bold before the colon, as on our bids ----
  const bullets = (items, { size = 9.5 } = {}) => {
    for (const it of items) {
      const headText = it.heading ? `${clean(it.heading)}: ` : '';
      const headW = headText ? bold.widthOfTextAtSize(headText, size) : 0;
      const lines = wrap(font, size, clean(it.text), W - 16 - headW);
      const h = Math.max(1, lines.length) * (size + 3) + 3;
      f.need(h + 4);
      f.page.drawText('\u2022', { x: M + 2, y: f.y - size, size, font, color: ctx.brand });
      if (headText) f.page.drawText(headText, { x: M + 12, y: f.y - size, size, font: bold, color: INK });
      lines.forEach((l, i) => { if (l) f.page.drawText(l, { x: M + 12 + (i === 0 ? headW : 0), y: f.y - size - i * (size + 3), size, font, color: INK2 }); });
      f.y -= h;
    }
    f.space(2);
  };
  if (Array.isArray(view.scope) && view.scope.length) { f.section(t('Scope of work')); bullets(view.scope); }

  // ---- LINE ITEMS: wrapped descriptions, header repeated on each new page ----
  f.section(t('Line items'));
  const show = lineColumns(view); // roofr-k (333): per-invoice choice of which columns the customer copy prints
  const colDefs = [{ key: 'desc', label: t('Description'), w: 0.44, align: 'left' }, { key: 'qty', label: t('Qty'), w: 0.1, align: 'right', on: show.quantity }, { key: 'unit', label: t('Unit'), w: 0.1, align: 'left', on: show.quantity },
    { key: 'price', label: t('Price'), w: 0.14, align: 'right', on: show.prices }, { key: 'tax', label: t('Tax'), w: 0.07, align: 'left' }, { key: 'amount', label: t('Amount'), w: 0.15, align: 'right', on: show.prices }];
  const kept = colDefs.filter((c) => c.on !== false); const keptW = kept.reduce((t, c) => t + c.w, 0);
  const cols = kept.map((c) => ({ ...c, w: c.w / keptW }));
  const xs = []; { let cx = M; for (const c of cols) { xs.push(cx); cx += c.w * W; } }
  const cell = (yy, i, s, fnt, size, color) => {
    const c = cols[i]; const t = fit(fnt, s, size, c.w * W - 8); const tw = fnt.widthOfTextAtSize(t, size);
    f.page.drawText(t, { x: c.align === 'right' ? xs[i] + c.w * W - 4 - tw : xs[i] + 4, y: yy, size, font: fnt, color });
  };
  const header = () => {
    f.need(40);
    cols.forEach((c, i) => cell(f.y - 10, i, c.label.toUpperCase(), bold, 7.5, ctx.brand));
    f.y -= 16;
    f.page.drawLine({ start: { x: M, y: f.y }, end: { x: M + W, y: f.y }, thickness: 0.8, color: ctx.brand });
  };
  header();
  for (const l of (view.lines || []).filter((x) => !excludedLine(x) && Number(x.visible ?? 1) !== 0)) { // staff exports must respect customer visibility too
    const desc = wrap(font, 9.5, l.description, cols[0].w * W - 8);
    const h = desc.length * 12 + 9;
    if (f.y - h < M + 24) { f.addPage(); header(); }
    desc.forEach((d, k) => { if (d) f.page.drawText(d, { x: M + 4, y: f.y - 13 - k * 12, size: 9.5, font, color: INK }); });
    const vals = { qty: qty(l.quantity_milli), unit: l.unit || '', price: money(l.unit_price_cents), tax: l.taxable ? t('yes') : t('no'), amount: money(l.line_total_cents) };
    cols.forEach((c, i) => { if (c.key !== 'desc') cell(f.y - 13, i, vals[c.key], font, 9.5, INK); });
    f.y -= h;
    f.page.drawLine({ start: { x: M, y: f.y }, end: { x: M + W, y: f.y }, thickness: 0.4, color: LINE });
  }

  // ---- totals under a brand rule, TOTAL large ----
  const pairs = [[t('Subtotal'), money(view.subtotal_cents)]];
  if (Number(view.roofr_fee_cents)) pairs.push([view.roofr_fee_label, money(view.roofr_fee_cents)]);
  if (Number(view.discount_cents)) pairs.push([view.coupon_code ? t('Discount (coupon {code})', { code: view.coupon_code }) : t('Discount'), `-${money(view.discount_cents)}`]);
  pairs.push([`${t(Number(view.tax_inclusive) ? 'Includes tax' : 'Tax')} (${(Number(view.tax_rate_bp || 0) / 100).toFixed(2)}%)`, money(view.tax_cents)]);
  pairs.push([t('TOTAL'), money(view.total_cents), 'big']);
  if (view.kind === 'invoice') {
    pairs.push([t('Paid'), money(view.paid_cents)]);
    if (Number(view.credited_cents)) pairs.push([t('Credits applied'), `-${money(view.credited_cents)}`]);
    pairs.push([clean((L.balance_due || t('Balance due')).toUpperCase()), money(view.balance_cents ?? (Number(view.total_cents) - Number(view.paid_cents) - Number(view.credited_cents || 0))), 'strong']);
  }
  if (view.kind === 'credit') pairs.push([t('Applied'), money(view.paid_cents)], [t('LEFT TO APPLY'), money(Number(view.total_cents) - Number(view.paid_cents)), 'strong']);
  if (!show.totals) pairs.length = 0; // roofr-k (333): this invoice's customer copy hides the totals block
  const tx = M + W * 0.55; const tw = W * 0.45;
  f.need(pairs.length * 17 + 40);
  f.y -= 18;
  if (pairs.length) f.page.drawRectangle({ x: tx, y: f.y - 2.5, width: tw, height: 2.5, color: ctx.brand });
  f.y -= 8;
  for (const [k, v, style] of pairs) {
    const big = style === 'big'; const strong = style === 'strong';
    const size = big ? 17 : strong ? 12 : 9.5; const rowH = big ? 28 : strong ? 20 : 15;
    const vf = big || strong ? bold : font; const vt = clean(v);
    const ky = f.y - rowH + (big ? 9 : 5);
    if (big || strong) f.page.drawText(clean(k), { x: tx, y: ky, size: 9, font: bold, color: big ? ctx.brand : INK, characterSpacing: 1.6 });
    else f.page.drawText(clean(k), { x: tx, y: ky, size: 9.5, font, color: MUTED });
    f.page.drawText(vt, { x: M + W - vf.widthOfTextAtSize(vt, size), y: ky, size, font: vf, color: big ? ctx.brand : INK });
    f.y -= rowH;
  }

  // ---- EXCLUSIONS / PAYMENTS (145) ----
  if (view.exclusions) { f.section(t('Exclusions')); f.text(view.exclusions, { size: 9.5, color: INK2, gap: 4 }); }
  if (view.payment_schedule) { f.section(t('Payments')); f.text(view.payment_schedule, { size: 9.5, color: INK2, gap: 4 }); }
  if (view.memo) { f.section(t('Memo')); f.text(view.memo, { size: 9.5, color: INK2, gap: 4 }); } // roofr-k (333): the invoice memo (default or typed)
  // ---- TERMS AND CONDITIONS ----
  f.section(t('Terms and conditions'));
  if (view.terms) { f.text(view.terms, { size: 9.5, color: INK2, gap: 4 }); f.space(4); }
  f.text(brand.payable_to, { size: 9.5, font: bold, gap: 4 });
  f.space(4);
  const payBox = payBoxDecision(view, { ready: !!opts.payUrl, url: opts.payUrl });
  if (payBox.show) drawPayBox(f, payBox.url);
  f.text(t(view.kind === 'invoice' ? 'Pay by check, cash or the method agreed with us. This document does not take card details or collect payment online.' : 'This document does not take card details or collect payment online.'), { size: 8.5, color: MUTED });
  if (view.footer) { f.space(6); f.text(view.footer, { size: 8.5, color: MUTED }); } // roofr-k (333): the invoice footer
  // ---- PRODUCT INFORMATION (145): the spec sheets this document cites ----
  if (Array.isArray(view.specs) && view.specs.length) {
    f.section(t('Product information'));
    bullets(view.specs.map((sp) => ({ heading: [sp.name, sp.manufacturer, sp.size].filter(Boolean).join(' - '), text: [sp.spec_line, sp.url].filter(Boolean).join('  ') })), { size: 9 });
  }
  f.finish();
  return ctx.doc.save({ useObjectStreams: false });
}
