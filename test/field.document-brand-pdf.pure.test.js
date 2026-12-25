import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { PDFDict, PDFDocument, PDFName } from '@cantoo/pdf-lib';
import { estimatePdf } from '../src/field/estimate-pdf.js';
import { documentPdf } from '../src/crm/invoice-pdf.js';

function textOf(bytes) {
  const raw = Buffer.from(bytes); const out = [];
  for (let at = 0;;) {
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
// A simple test rectangle, not a customer logo.
const logo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABgAAAAMCAIAAAD3UuoiAAAAF0lEQVR4nGMQDFWiCmIYNWjUoFGD8CEAxZeZAe4D/doAAAAASUVORK5CYII=';
const brand = {
  name: 'Example Company', address: '100 Company Road\nExample, KY 40300', phone: '(555) 010-2000',
  salesperson_name: 'Avery Example', contact_name: 'Office Example', contact_phone: '(555) 010-2001',
  email: 'office@example.test', contact_email: 'reply@example.test', logo, color: '#115522', payable_to: 'All checks payable to Example Company.',
  job: { code: 'TEST-7', address: '50 Customer Street' },
};
const claim = {
  estimate: { name: 'Repair scope', kind: 'structure', status: 'locked' },
  job: { job_code: 'TEST-7', customer_name: 'Test Customer', address: '50 Customer Street' },
  items: [{ area: 'Roof', description: 'Shingles', quantity: 2, unit: 'SQ', unit_price_cents: 10000, total_cents: 20000 }],
  totals: { materials_cents: 20000, subtotal_cents: 20000, rcv_cents: 20000, depreciation_cents: 0, acv_cents: 20000, deductible_cents: 0, net_claim_cents: 20000 },
};
const crm = {
  id: 9, number: 'TEST-7', title: 'Repair scope', issue_date: '2026-11-30', status: 'issued',
  subtotal_cents: 20000, tax_cents: 0, total_cents: 20000, paid_cents: 0,
  snapshot: { customer: { name: 'Test Customer' } },
  lines: [{ description: 'Shingles', quantity_milli: 2000, unit: 'sq', unit_price_cents: 10000, line_total_cents: 20000 }],
};

async function sharedChecks(bytes, type) {
  const text = textOf(bytes);
  for (const expected of ['EXAMPLE COMPANY', type, 'Avery Example', '100 Company Road', 'Example, KY 40300',
    'reply@example.test', '(555) 010-2000', 'Sales contact: (555) 010-2001', '50 Customer Street', '$200.00']) {
    assert.ok(text.includes(expected), `expected ${expected}`);
  }
  assert.doesNotMatch(text, /Office Example|office@example\.test/);
  const first = (await PDFDocument.load(bytes)).getPage(0);
  assert.ok(first.node.Resources().lookup(PDFName.of('XObject'), PDFDict).keys().length >= 1);
}

test('claim estimate and CRM invoice, estimate and credit use the same synthetic fixture branding', async () => {
  await sharedChecks(await estimatePdf(claim, { brand }), 'ESTIMATE');
  for (const [kind, label] of [['invoice', 'INVOICE'], ['estimate', 'ESTIMATE'], ['credit', 'CREDIT MEMO']]) {
    await sharedChecks(await documentPdf({ ...crm, kind }, brand), label);
  }
});

test('long claim estimate paginates, repeats the table header and never needs a remote logo', async () => {
  const bytes = await estimatePdf({ ...claim,
    items: Array.from({ length: 100 }, () => claim.items[0]),
  }, { brand: { ...brand, logo: 'https://example.test/logo.png', contact_phone: '', contact_email: '' } });
  const doc = await PDFDocument.load(bytes);
  assert.ok(doc.getPageCount() > 2);
  assert.equal(doc.getPage(0).node.Resources().lookupMaybe(PDFName.of('XObject'), PDFDict)?.keys().length ?? 0, 0);
  const text = textOf(bytes);
  assert.ok(text.match(/Description/g).length > 1);
  assert.doesNotMatch(text, /Sales contact:/);
  assert.ok(text.includes('Net claim'));
  assert.ok(text.includes('office@example.test'));
});
