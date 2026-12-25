// test/field.pdf-imagery.test.js — no database. r6 photoai (2026-10-05): every page footer of a proposal, change order
// and material order built on a measure drawn on KyFromAbove imagery carries "Imagery: KyFromAbove" (Roofr plan 2,
// Attribution); a document with no measure, or a typed-totals ('manual') measure, carries none. pdf-lib flate-compresses
// content streams and writes text as hex, so each page's streams are inflated and searched for the hex of the words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';

const P = await import('../src/field/pdf.js');
const { usesImagery } = await import('../src/field/proposals.js');

const hex = s => Buffer.from(s, 'latin1').toString('hex').toUpperCase();
async function pages(buf) {
  const d = await PDFDocument.load(buf);
  return d.getPages().map(page => {
    const c = page.node.Contents(); const refs = c instanceof PDFArray ? c.asArray() : [c];
    return refs.map(ref => { const s = d.context.lookup(ref); const raw = Buffer.from(s.contents); return (String(s.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n');
  });
}
const CREDIT = hex('Imagery: KyFromAbove');
const at = new Date('2026-10-05T15:00:00Z');
const line = (name, cents) => ({ catalog_id: 1, name, type: 'material', qty: 10, unit: 'sq', unit_price_cents: cents, line_total_cents: cents * 10, show: true });
const option = (key, label) => ({ key, label, ready: true, lines: [line('Shingles', 12000), line('Underlayment', 3000)], subtotal_cents: 150000, discount_cents: 0, tax_rate_bp: 0, tax_cents: 0, total_cents: 150000, incomplete: [] });
const proposal = (extra = {}) => ({
  id: 9, number: 'P-0009', business: { name: 'Example Roofing' }, customer: { name: 'Test Customer' }, job: { job_code: '26-09-Test', customer_name: 'Test Customer', address: '1 Test Way' },
  options: [option('good', 'Good'), option('better', 'Better')], chosen_option: null, sent_at: at, expires_at: null, intro: 'Intro text.', terms: '', warranty: '', show_qty: true, show_unit_price: false,
  drive_note: 'Not mirrored to Drive yet.', ...extra,
});
const changeOrder = (extra = {}) => ({
  number: 1, proposal_number: 'P-0009', option_label: 'Good', business: { name: 'Example Roofing' }, customer: { name: 'Test Customer' }, job: { job_code: '26-09-Test', address: '1 Test Way', customer_name: 'Test Customer' },
  description: 'Replace two sheets of decking.', lines: [{ description: 'Decking', qty: 2, unit: 'sheet', unit_price_cents: 6500, line_total_cents: 13000 }], delta_cents: 13000, original_total_cents: 150000, new_total_cents: 163000, drive_note: '', ...extra,
});
const order = (extra = {}) => ({
  proposal: { number: 'P-0009', job_code: '26-09-Test', option_label: 'Good', customer_name: 'Test Customer', address: '1 Test Way', ...extra },
  groups: [{ supplier: 'ABC Supply', items: [{ name: 'Shingles', sku: 'S-1', qty: 10, unit: 'sq', unit_cost_cents: 9000, total_cents: 90000 }], subtotal_cents: 90000 }], totals: { known_cents: 90000, unknown_items: 0, items: 1 }, drive_note: '',
});

test('usesImagery: a drawn measure credits KyFromAbove; manual totals or no measure do not (fixture that must fail: manual)', () => {
  assert.equal(usesImagery(4, 'draw'), true);
  assert.equal(usesImagery(4, 'draw+lidar'), true);
  assert.equal(usesImagery(4, null), true, 'a deleted measure still used imagery when the proposal froze it');
  assert.equal(usesImagery(4, 'manual'), false);
  assert.equal(usesImagery(null, 'draw'), false);
});

test('proposal PDF: the KyFromAbove credit is on every page when imagery is used, on none when it is not', async () => {
  const withImagery = await pages(await P.proposalPdf(proposal({ imagery: true }), { at }));
  assert.ok(withImagery.length >= 2, `${withImagery.length} pages`); // density fix (2026-12-16): sections flow, so this fixture is 2 dense pages, not 4 sparse ones
  withImagery.forEach((t, i) => assert.ok(t.includes(CREDIT), `page ${i + 1} lacks the credit`));
  const without = await pages(await P.proposalPdf(proposal({ imagery: false }), { at }));
  without.forEach((t, i) => assert.ok(!t.includes(CREDIT), `page ${i + 1} credits imagery it did not use`));
});

test('signed proposal PDF keeps the credit on the signature page too', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
  const t = await pages(await P.proposalPdf(proposal({ imagery: true, chosen_option: 'good' }), { at, signed: true, signature: { png, name: 'Pat Example', email: '', signed_at: at, ip: '203.0.113.9', hash: 'a'.repeat(64) } }));
  t.forEach((x, i) => assert.ok(x.includes(CREDIT), `signed page ${i + 1}`));
});

test('change order and material order PDFs carry the credit on every page only when their proposal used imagery', async () => {
  for (const t of await pages(await P.changeOrderPdf(changeOrder({ imagery: true }), { at }))) assert.ok(t.includes(CREDIT));
  for (const t of await pages(await P.changeOrderPdf(changeOrder({ imagery: false }), { at }))) assert.ok(!t.includes(CREDIT));
  for (const t of await pages(await P.orderPdf(order({ imagery: true }), { at }))) assert.ok(t.includes(CREDIT));
  for (const t of await pages(await P.orderPdf(order({}), { at }))) assert.ok(!t.includes(CREDIT));
});

test('same input, same bytes: the credit keeps proposal PDFs deterministic', async () => {
  const a = Buffer.from(await P.proposalPdf(proposal({ imagery: true }), { at }));
  const b = Buffer.from(await P.proposalPdf(proposal({ imagery: true }), { at }));
  assert.ok(a.equals(b));
});
