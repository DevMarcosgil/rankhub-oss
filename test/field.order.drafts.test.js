// test/field.order.drafts.test.js - no database. supplierEmailDrafts (src/field/order.js), shown by views/tools/field-order.ejs
// under "Draft email to each supplier (nothing is sent)": one draft per real supplier with that supplier's lines and quantities,
// and nothing leaves the process when the drafts are built.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const { supplierEmailDrafts, NO_SUPPLIER } = await import('../src/field/order.js');

const item = (name, qty, unit, sku = null) => ({ name, sku, qty, unit, unit_cost_cents: 1000, total_cents: 1000 * qty });
const order = (extra = {}) => ({
  proposal: { number: 'P-1042', job_code: 'J-318', address: '1427 Maple Lane, Richmond, KY' },
  record: { supplier_ref: 'PO-77' },
  groups: [
    { supplier: 'ABC Supply', items: [item('Architectural shingle', 42, 'bundle', 'GAF-TL'), item('Ridge vent', 3, 'ea')] },
    { supplier: 'Beacon', items: [item('Synthetic underlayment', 5, 'roll')] },
    { supplier: NO_SUPPLIER, items: [item('Roof nails', 2, 'box')] },
  ],
  ...extra,
});

test('one draft per real supplier, each with its own lines and quantities; the no-supplier group gets none', () => {
  const drafts = supplierEmailDrafts(order());
  assert.deepEqual(drafts.map(d => d.supplier), ['ABC Supply', 'Beacon']);
  const [abc, beacon] = drafts;
  assert.match(abc.body, /^Hello ABC Supply,/);
  assert.match(abc.body, /^- 42 bundle Architectural shingle \(SKU GAF-TL\)$/m);
  assert.match(abc.body, /^- 3 ea Ridge vent$/m);
  assert.doesNotMatch(abc.body, /Synthetic underlayment|Roof nails/, "another supplier's lines never go in this draft");
  assert.match(beacon.body, /^- 5 roll Synthetic underlayment$/m);
  assert.doesNotMatch(beacon.body, /shingle|Ridge vent|Roof nails/);
  for (const d of drafts) {
    assert.match(d.subject, /^Material order P-1042 - job J-318 \(your ref PO-77\)$/);
    assert.match(d.body, /job J-318, 1427 Maple Lane, Richmond, KY:/);
    assert.equal(d.to, '', 'no branch contact is held, so the recipient stays blank');
  }
});

test('no suppliers set means no drafts; a ref-less order has no "your ref" in the subject', () => {
  assert.deepEqual(supplierEmailDrafts(order({ groups: [{ supplier: NO_SUPPLIER, items: [item('Roof nails', 2, 'box')] }] })), []);
  const [d] = supplierEmailDrafts(order({ record: null }));
  assert.equal(d.subject, 'Material order P-1042 - job J-318');
});

test('building drafts never sends: no network call, no mail module in order.js, plain data back', () => {
  const fetchSpy = mock.method(globalThis, 'fetch', async () => { throw new Error('fetch must not be called'); });
  const connectSpy = mock.method(net.Socket.prototype, 'connect', function () { throw new Error('socket connect must not be called'); });
  try {
    const drafts = supplierEmailDrafts(order());
    assert.ok(Array.isArray(drafts) && !(drafts instanceof Promise), 'synchronous plain array, nothing pending');
    assert.equal(fetchSpy.mock.callCount(), 0);
    assert.equal(connectSpy.mock.callCount(), 0);
    assert.deepEqual(JSON.parse(JSON.stringify(drafts)), drafts, 'only data');
  } finally { fetchSpy.mock.restore(); connectSpy.mock.restore(); }
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../src/field/order.js'), 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map(m => m[1]);
  assert.ok(imports.length > 3);
  for (const spec of imports) assert.doesNotMatch(spec, /email|mail|notif|push|chat/i, `order.js must not import a sender: ${spec}`);
  const fn = src.slice(src.indexOf('export function supplierEmailDrafts'), src.indexOf('export function orderRows'));
  assert.doesNotMatch(fn.replace(/\/\/.*$/gm, ''), /\b(sendMail|sendEmail|send\w*Email|fetch|await)\b/, 'the draft builder calls no sender');
});
