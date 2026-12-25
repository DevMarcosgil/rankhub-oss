import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { estimatePdf } from '../src/field/estimate-pdf.js';

// Read the actual PDF drawing operations as in crm.pdf-header.test.js.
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
const item = { area: 'Entry', kind: 'item', description: 'Install trim', quantity: '3', unit: 'LF',
  unit_price_cents: 50005, total_cents: 150015, note: 'Private crew memo' };
const example = {
  estimate: { id: 7, revision: 3, name: 'Storm repairs', status: 'draft', kind: 'structure', created_at: new Date('2026-11-07T10:00:00Z'),
    layout: { comments: 'Agreed coverage', print_comments: false } },
  job: { job_code: 'JOB-42', customer_name: 'Sam Example', address: '42 Sample Lane' },
  insurance: { carrier: 'Sample Mutual', date_of_loss: new Date('2026-10-23T00:00:00Z'), claim_number: 'AB-012', policy_number: 'PRIVATE-POLICY' },
  items: [item], totals: { labor_cents: 150015, subtotal_cents: 150015, rcv_cents: 150015, depreciation_cents: 10,
    acv_cents: 150005, deductible_cents: 10000, net_claim_cents: 140005 },
};

test('Field prints the CRM letterhead and actual insurance summary without internal or payment data', async () => {
  const pdf = await estimatePdf(example, { brand });
  const text = textOf(pdf);
  for (const key of ['EXAMPLE ROOFING', brand.email, brand.website, brand.phone, brand.address, '42 Sample Lane',
    'Sam Example', 'JOB-42', 'Storm repairs', 'AB-012', 'Sample Mutual', '2026-10-23', 'Revision 3',
    'Entry', 'Install trim', '$500.05', 'Replacement cost (RCV)', '$1,500.15', '-$0.10', 'Actual cash value (ACV)',
    '$1,500.05', '-$100.00', 'Net claim', '$1,400.05', 'Page 1 of 1']) assert.ok(text.includes(key), key);
  assert.doesNotMatch(text, /DRAFT|PRIVATE-POLICY|Private crew memo|Agreed coverage|payable|Pay online|all checks/i);
  assert.deepEqual(await estimatePdf(example, { brand }), pdf);
  assert.notDeepEqual(await estimatePdf(example), pdf);
});

test('opted-in comments, minimums and long wrapped descriptions survive pagination with repeating headers', async () => {
  const input = { ...example, estimate: { ...example.estimate, layout: { print_comments: 1, comments: 'Agreed coverage' } },
    items: Array.from({ length: 90 }, (_, i) => ({ ...item, description: 'A'.repeat(140) + ' EndLine-' + i })),
    adjustments: [{ group: 'Trip minimum', total_cents: 9901 }] };
  const text = textOf(await estimatePdf(input, { brand: { ...brand, logo: 'data:image/png;base64,YQ==' } }));
  assert.match(text, /EndLine-89/);
  assert.equal((text.match(/EndLine-/g) || []).length, 90);
  assert.ok((text.match(/Description/g) || []).length >= 3);
  assert.match(text, /Trip minimum/);
  assert.match(text, /\$99\.01/);
  assert.match(text, /Agreed coverage/);
  const pages = [...text.matchAll(/Page (\d+) of (\d+)/g)];
  assert.ok(pages.length > 2);
  for (const [i, match] of pages.entries()) assert.deepEqual(match.slice(1), [String(i + 1), String(pages.length)]);
});

test('invalid cents are never rounded or replaced with a made-up zero on the branded estimate', async () => {
  for (const value of ['invalid', null, '9.95', Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(estimatePdf({ ...example, totals: { ...example.totals, rcv_cents: value } }, { brand }), /cents/);
  }
});
