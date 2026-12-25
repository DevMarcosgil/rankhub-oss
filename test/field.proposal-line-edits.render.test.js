// test/field.proposal-line-edits.render.test.js — Roofr lane L2, no database: the show toggles (line subtotals, section subtotals,
// quantities, unit prices) on the customer page and the PDF, the adjustment and sales tax rows, the editor's new fields, and
// duplicate option (RX-w3-29). Pure: no database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import path from 'node:path';
import ejs from 'ejs';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const { identity } = await import('../src/i18n.js');
const { proposalPdf } = await import('../src/field/pdf.js');
const PR = await import('../src/field/proposals.js');
const { groupBySection } = await import('../src/field/templates.js');

const hex = s => Buffer.from(s, 'latin1').toString('hex').toUpperCase();
async function pages(buf) {
  const d = await PDFDocument.load(buf);
  return d.getPages().map(page => {
    const c = page.node.Contents(); const refs = c instanceof PDFArray ? c.asArray() : [c];
    return refs.map(ref => { const s = d.context.lookup(ref); const raw = Buffer.from(s.contents); return (String(s.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n');
  });
}
const at = new Date('2026-11-01T15:00:00Z');
const lines = [
  { catalog_id: 1, name: 'Shingles', type: 'material', qty: 10, unit: 'sq', unit_price_cents: 12345, line_total_cents: 123450, section: 'Roof', show: true },
  { catalog_id: 2, name: 'Labor', type: 'labor', qty: 4, unit: 'hr', unit_price_cents: 6789, line_total_cents: 27156, section: 'Crew', show: true },
];
const option = (extra = {}) => ({ key: 'good', label: 'Good', ready: true, lines, section_groups: groupBySection(lines), subtotal_cents: 150606, adjustment_cents: 0, discount_cents: 0, tax_rate_bp: 0, tax_cents: 0, total_cents: 150606, cost_cents: 90000, incomplete: [], upgrades: [], ...extra });
const proposal = (extra = {}) => ({
  id: 9, number: 'P-0009', status: 'sent', can_sign: false, expired: false, business: { name: 'Example Roofing' }, customer: { name: 'Test Customer' }, job: { id: 3, job_code: 'J-1', customer_name: 'Test Customer', address: '1 Test Way' },
  options: [option()], chosen_option: null, sent_at: at, expires_at: null, intro: '', terms: '', warranty: '', show_qty: true, show_unit_price: true, photo_ids: [], photos: [], attachments: [], change_orders: [], signatures: [], chosen_options: [], chosen_upgrades: {}, multi_select: false,
  public_token: 'a'.repeat(32), drive_note: '', ...extra,
});
const pdfText = async (v) => (await pages(await proposalPdf(v, { at }))).join('\n');
const page = (p) => ejs.renderFile(path.resolve('views/public/proposal.ejs'), { p, error: null, branding: null, title: 'Proposal', asset: (x) => x }, { views: [path.resolve('views')] });

test('RX-w8-23 customer page: line and section subtotals switch off; quantities and unit prices follow their own toggles; the total stays', async () => {
  const on = await page(proposal());
  for (const t of ['$1,234.50', '$271.56', '$123.45', '$67.89', '$1,506.06']) assert.ok(on.includes(t), `${t} shown`);
  const off = await page(proposal({ show_line_subtotals: false, show_section_subtotals: false }));
  for (const t of ['$1,234.50', '$271.56']) assert.ok(!off.includes(t), `${t} hidden (line and section subtotals)`);
  assert.ok(off.includes('$1,506.06'), 'the option total always shows'); assert.ok(off.includes('$123.45'), 'unit price still on');
  const noQtyPrice = await page(proposal({ show_qty: false, show_unit_price: false }));
  assert.ok(!noQtyPrice.includes('$123.45') && !noQtyPrice.includes('10 sq'), 'quantity and unit price hidden'); assert.ok(noQtyPrice.includes('$1,234.50'));
  const onlyLines = await page(proposal({ show_section_subtotals: false }));
  assert.ok(onlyLines.includes('$1,234.50'), 'line total of the Shingles line, section subtotal is the same figure here'); assert.ok(onlyLines.includes('$271.56'));
});

test('RX-w8-23 PDF: the same toggles', async () => {
  const on = await pdfText(proposal());
  assert.ok(on.includes(hex('$1,234.50')) && on.includes(hex('$1,506.06')));
  const off = await pdfText(proposal({ show_line_subtotals: false, show_section_subtotals: false }));
  assert.ok(!off.includes(hex('$1,234.50')) && !off.includes(hex('$271.56')), 'line and section subtotals gone'); assert.ok(off.includes(hex('$1,506.06')), 'total stays');
});

test('RX-w8-20 / RX-w8-22 customer page and PDF: an Adjustment row when the subtotal was typed, a Sales tax row from per-line or typed tax', async () => {
  const adj = proposal({ options: [option({ subtotal_cents: 160000, adjustment_cents: 9394, total_cents: 160000 })] });
  const html = await page(adj);
  assert.match(html, /Adjustment<\/td><td class="num">\$93\.94/); assert.match(html, /Subtotal<\/td><td class="num">\$1,600\.00/);
  const pdf = await pdfText(adj); assert.ok(pdf.includes(hex('Adjustment')) && pdf.includes(hex('$93.94')));
  const taxed = proposal({ options: [option({ tax_rate_bp: 600, tax_cents: 5000, tax_mixed: true, total_cents: 155606 })] });
  const th = await page(taxed);
  assert.match(th, /Sales tax<\/td><td class="num">\$50\.00/, 'mixed rates: no single percent in the label');
  const flat = await page(proposal({ options: [option({ tax_rate_bp: 600, tax_cents: 9036, total_cents: 159642 })] }));
  assert.match(flat, /Sales tax \(6\.00%\)/);
  const typedOnly = await page(proposal({ options: [option({ tax_rate_bp: 0, tax_cents: 12345, tax_overridden: true, total_cents: 162951 })] }));
  assert.match(typedOnly, /Sales tax<\/td><td class="num">\$123\.45/, 'a typed tax shows even when the proposal rate is 0');
  const none = await page(proposal());
  assert.doesNotMatch(none, /Sales tax/); assert.doesNotMatch(none, /Adjustment/);
});

test('editor partial: every line field, the option fields and the show toggles render with their form names', async () => {
  const o = { ...option({ rate_bp: 3000, pricing: 'margin', mode: 'line', subtotal_override_cents: 160000, calc_subtotal_cents: 150606, min_rate_bp: 2500, tax_cents: 0 }), lines: [
    { catalog_id: 7, name: 'Timberline HDZ', qty: 58, quantity: 52.63, unit: 'bundle', unit_cost_cents: 3800, cost_cents: 220400, coverage: 32.8, waste_pct: 10, measure_keys: ['area_pitched_sqft'], typed: { waste_pct: 10, coverage: null, unit_cost_cents: null, measure_keys: null, qty: null }, tax_bp: 650, rate_bp: 3000, linked: true, show: true, line_total_cents: 314857, gross_profit_cents: 94457 }] };
  const html = await ejs.renderFile(path.resolve('views/partials/field-proposal-editor.ejs'), { tr: identity, p: proposal({ options: [o], show_line_subtotals: false, expires: true, expires_days: 30 }), x: {}, money: c => '$' + (Number(c) / 100).toFixed(2) }, { views: [path.resolve('views')] });
  for (const f of ['mapping', 'coverage', 'unit_cost', 'waste_pct', 'qty', 'tax_pct', 'remove']) assert.ok(html.includes(`name="oe__good__line__7__${f}"`), `line field ${f}`);
  for (const f of ['subtotal_override', 'tax_override', 'min_rate_pct']) assert.ok(html.includes(`name="oe__good__${f}"`), `option field ${f}`);
  for (const f of ['show_qty', 'show_unit_price', 'setting__show_line_subtotals', 'setting__show_section_subtotals', 'setting__expires', 'setting__expires_days']) assert.ok(html.includes(`name="${f}"`), `setting ${f}`);
  assert.match(html, /name="oe__good__line__7__waste_pct"[^>]*value="10"/); assert.match(html, /name="oe__good__subtotal_override"[^>]*value="1600\.00"/); assert.match(html, /name="oe__good__line__7__tax_pct"[^>]*value="6\.50"/);
  assert.match(html, /name="setting__show_line_subtotals" value="1" >|name="setting__show_line_subtotals" value="1" \s*>/, 'line subtotals box is unticked');
});

test('RX-w3-29 duplicate option: copies a template option or an added one, with its line edits and fresh upgrade ids; capped at the option limit', () => {
  const template = { options: { good: { label: 'Good', pricing: 'margin', rate_bp: 3000 } }, items: [{ id: 1, option: 'good', catalog_id: 7, qty_override: null, sort: 0 }] };
  const e0 = { options: { good: { lines: { 7: { waste_pct: 10 } }, upgrades: [{ id: 'uabcdef01', name: 'Ridge vent', price_cents: 50000, default_on: false }] } }, settings: { show_line_subtotals: false } };
  const d1 = PR.duplicateOptionEdit(e0, template, { option: 'good' });
  assert.deepEqual(Object.keys(d1.options).sort(), ['good', 'x1']);
  assert.equal(d1.options.x1.copy_of, 'good'); assert.equal(d1.options.x1.label, 'Good copy'); assert.equal(d1.options.x1.lines['7'].waste_pct, 10);
  assert.notEqual(d1.options.x1.upgrades[0].id, 'uabcdef01'); assert.equal(d1.options.x1.upgrades[0].name, 'Ridge vent');
  assert.deepEqual(d1.settings, { show_line_subtotals: false }, 'settings carried');
  const d2 = PR.duplicateOptionEdit(d1, template, { option: 'x1', label: 'Third try' });
  assert.equal(d2.options.x2.copy_of, 'good', 'a copy of a copy still points at the template option'); assert.equal(d2.options.x2.label, 'Third try');
  assert.equal(PR.optionSpecs(template, d2).length, 3, 'good + two copies: more than one extra option');
  assert.throws(() => PR.duplicateOptionEdit(e0, template, { option: 'nope' }), /Pick the option/);
  let e = e0; for (let i = 0; i < PR.MAX_OPTIONS - 1; i++) e = PR.duplicateOptionEdit(e, template, { option: 'good' });
  assert.equal(PR.optionSpecs(template, e).length, PR.MAX_OPTIONS);
  assert.throws(() => PR.duplicateOptionEdit(e, template, { option: 'good' }), /at most/);
});

test('RX-w8-37 customer page: the selection box, per-option and per-upgrade amounts for the live total, and the notes box when signing', async () => {
  const signing = proposal({ can_sign: true, pdf_sha256: 'h'.repeat(64), options: [option({ tax_rate_bp: 600, tax_cents: 9036, total_cents: 159642, upgrades: [{ id: 'u1', name: 'Ridge vent', description: '', price_cents: 50000, default_on: false }] })] });
  const html = await page(signing);
  assert.match(html, /id="selection"/); assert.match(html, /data-total="159642" data-tax="600"/); assert.match(html, /name="upgrades" value="good:u1" data-opt="good" data-price="50000"/);
  assert.match(html, /<textarea id="note"[^>]*maxlength="2000"/); assert.match(html, /note: \(document\.getElementById\('note'\)/);
  const viewOnly = await page(proposal());
  assert.doesNotMatch(viewOnly, /id="selection"/); assert.doesNotMatch(viewOnly, /id="note"/);
  const second = await page({ ...signing, status: 'partially_signed', chosen_option: 'good', chosen_options: ['good'] });
  assert.doesNotMatch(second, /id="note"/, 'the co-signer signs the same option and adds no note');
});

test('2026-11-13 offer notes: one line each under the options on the customer page and the PDF; totals unchanged; editor fields', async () => {
  const LE = await import('../src/field/line-edits.js');
  const two = [option({ label: 'Option A' }), option({ key: 'better', label: 'Option B', total_cents: 200000, subtotal_cents: 200000 })];
  const base = { trip_credit_cents: 12500, priority_pct: 10, options: two };
  const v = proposal({ ...base, offer_notes: LE.offerNotes(base) });
  const trip = 'Trip fee: $125.00 for the visit and inspection, credited in full toward the option you approve.';
  const prio = 'Priority scheduling: add 10% to any option (Option A $1,656.67; Option B $2,200.00) and we finish by the end of the week we start, or the priority fee is waived.';
  const html = await page(v);
  assert.ok(html.includes(trip), 'trip line on the page'); assert.ok(html.includes(prio), 'priority line on the page');
  assert.ok(html.indexOf(trip) > html.lastIndexOf('class="opt'), 'under the options');
  assert.match(html, /Total<\/td><td class="num">\$1,506\.06/, 'option total unchanged');
  const pdf = await pdfText(v);
  assert.ok(pdf.includes(hex('$125.00')) && pdf.includes(hex('Trip fee')), 'trip line in the PDF');
  assert.ok(pdf.includes(hex('Priority scheduling')) && pdf.includes(hex('$1,656.67')), 'priority line in the PDF');
  const none = proposal({ offer_notes: [] });
  assert.doesNotMatch(await page(none), /Trip fee|Priority scheduling/); const np = await pdfText(none); assert.ok(!np.includes(hex('Trip fee')) && !np.includes(hex('Priority scheduling')));
  const ed = await ejs.renderFile(path.resolve('views/partials/field-proposal-editor.ejs'), { tr: identity, p: proposal({ trip_credit_cents: 12500, priority_pct: 10 }), x: {}, money: c => '$' + (Number(c) / 100).toFixed(2) }, { views: [path.resolve('views')] });
  assert.match(ed, /Trip fee credited toward the repair \(\$\)<input name="setting__trip_credit"[^>]*value="125\.00"/);
  assert.match(ed, /name="setting__priority_pct"[^>]*value="10"/);
  const edOff = await ejs.renderFile(path.resolve('views/partials/field-proposal-editor.ejs'), { tr: identity, p: proposal({ trip_credit_cents: null, priority_pct: null }), x: {}, money: c => '$' + (Number(c) / 100).toFixed(2) }, { views: [path.resolve('views')] });
  assert.match(edOff, /name="setting__trip_credit"[^>]*value=""/); assert.match(edOff, /name="setting__priority_pct"[^>]*value=""/);
});
