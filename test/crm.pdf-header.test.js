// Estimate and proposal PDFs: no status word (a draft must not say DRAFT), and the company block from payment
// settings (name, phone, email, address, website) prints in the header. No database. Fixture names only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { documentPdf } from '../src/crm/invoice-pdf.js';
import { contactLine } from '../src/crm/doc-brand.js';
import { proposalPdf } from '../src/field/pdf.js';

function textOf(bytes) {
  const raw = Buffer.from(bytes); const out = []; let at = 0;
  for (;;) {
    const s = raw.indexOf('stream', at); if (s < 0) break;
    let start = s + 6; if (raw[start] === 0x0d) start++; if (raw[start] === 0x0a) start++;
    const e = raw.indexOf('endstream', start); if (e < 0) break;
    let body = raw.subarray(start, e);
    try { body = inflateSync(body); } catch { /* not compressed */ }
    for (const m of body.toString('latin1').matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out.push(Buffer.from(m[1], 'hex').toString('latin1'));
    at = e + 9;
  }
  return out.join(' | ');
}
const brand = {
  name: 'Example Roofing', contact_name: 'Pat Example', address: '1 Test Way', phone: '(555) 010-2000',
  email: 'office@example.com', website: 'example.test', logo: '', color: '#1f3a5f',
  payable_to: 'All checks should be made out to Example Roofing.', job: null,
};
const draft = {
  id: 4, kind: 'estimate', number: '', status: 'draft', title: 'Roof', issue_date: '2026-10-09', due_date: null,
  lines: [{ description: 'Shingles', quantity_milli: 1000, unit: 'sq', unit_price_cents: 10000, taxable: false, line_total_cents: 10000 }],
  subtotal_cents: 10000, discount_cents: 0, tax_rate_bp: 0, tax_cents: 0, total_cents: 10000, paid_cents: 0,
  notes: '', terms: '', scope: [], snapshot: { customer: { name: 'Lee Sample' } },
};

test('contact line keeps phone, email and website together', () => {
  assert.equal(contactLine(brand), 'Pat Example  ·  (555) 010-2000  ·  office@example.com  ·  example.test');
});

test('a draft estimate PDF has the company block and no status', async () => {
  const text = textOf(await documentPdf(draft, brand));
  for (const s of ['EXAMPLE ROOFING', 'Pat Example', '(555) 010-2000', 'office@example.com', 'example.test', '1 Test Way', 'ESTIMATE', 'Lee Sample']) {
    assert.ok(text.includes(s), `PDF shows ${s}`);
  }
  assert.doesNotMatch(text, /DRAFT/i);
  assert.doesNotMatch(text, /\bStatus\b/);
});

test('a proposal PDF has the company block and no draft banner', async () => {
  const view = {
    id: 9, number: 'P-0009', business: { name: 'Example Roofing', phone: '(555) 010-2000', email: 'office@example.com', website: 'example.test', address: '1 Test Way' },
    customer: { name: 'Lee Sample' }, job: { job_code: '26-09-Test', customer_name: 'Lee Sample', address: '1 Test Way' },
    options: [{ key: 'good', label: 'Good', ready: true, lines: [{ catalog_id: 1, name: 'Shingles', type: 'material', qty: 1, unit: 'sq', unit_price_cents: 10000, line_total_cents: 10000, show: true }], subtotal_cents: 10000, discount_cents: 0, tax_rate_bp: 0, tax_cents: 0, total_cents: 10000, incomplete: [] }],
    chosen_option: null, sent_at: null, expires_at: null, intro: '', terms: '', warranty: '', show_qty: true, show_unit_price: false, drive_note: '',
  };
  const text = textOf(await proposalPdf(view, { at: new Date('2026-10-09T15:00:00Z') }));
  for (const s of ['Example Roofing', '(555) 010-2000', 'office@example.com', 'example.test', '1 Test Way']) assert.ok(text.includes(s), `proposal shows ${s}`);
  assert.doesNotMatch(text, /DRAFT/i);
  assert.doesNotMatch(text, /\bStatus\b/);
});
