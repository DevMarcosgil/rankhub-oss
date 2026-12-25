import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverageKey, keysOf, checkPolicyDates, formTitle, mergeCoverages, readyToCopy, documentationRows, redactClaim, maskBareAmounts } from '../src/field/claim-rules.js';

test('a claim note masks an amount typed without a dollar sign, and leaves dates and counts', () => {
  const masked = [
    ['Deductible is 1,500 on this one', 'Deductible is *** on this one'],
    ['Carrier paid 800.00 today', 'Carrier paid *** today'],
    ['They sent 2500.50', 'They sent ***'],
    ['Offer was 12k', 'Offer was ***k'],
    ['Came to 1500 dollars', 'Came to *** dollars'],
    ['deductible 1500', 'deductible ***'],
    ['Deductible: 1500.', 'Deductible: ***.'],
    ['RCV of 18400, ACV was about 15200', 'RCV of ***, ACV was about ***'],
    ['a 1000 deductible applies', 'a *** deductible applies'],
    ['Net -1,250 after depreciation', 'Net -*** after depreciation'],
    ['Supplement approved for 3,200.75', 'Supplement approved for ***'],
  ];
  for (const [said, want] of masked) assert.equal(maskBareAmounts(said), want, said);
  const kept = [
    'Adjuster visit on 11/12/2026 at 3:30 pm',
    'Loss dated 2026-11-12',
    'Paid 30 days ago',
    'Due 11/20',
    'Approved 2 squares of shingles',
    'Call 859-555-0100 about claim CLM-20261112',
    'Roof is 24 squares, pitch 6/12',
    'Already hidden $***',
    '',
  ];
  for (const said of kept) assert.equal(maskBareAmounts(said), said, said);
  assert.equal(maskBareAmounts(null), '');
});

test('coverage letters are only A B C D', () => {
  assert.equal(coverageKey('a'), 'A');
  assert.equal(coverageKey(' D '), 'D');
  assert.throws(() => coverageKey('E'), /A, B, C or D/);
  assert.deepEqual(keysOf('a, c'), ['A', 'C']);
  assert.throws(() => keysOf(''), /Tick at least one/);
});

test('policy end date cannot be before the effective date', () => {
  assert.deepEqual(checkPolicyDates('2026-01-01', '2026-12-31'), { effective: '2026-01-01', expires: '2026-12-31' });
  assert.deepEqual(checkPolicyDates(null, null), { effective: null, expires: null });
  assert.throws(() => checkPolicyDates('2026-06-01', '2026-01-01'), /after the end date/);
});

test('a blank authorization keeps the gap label and an empty other form needs a name', () => {
  assert.equal(formTitle('authorization', ''), 'Authorization');
  assert.equal(formTitle('completion', '  '), 'Certificate of completion');
  assert.equal(formTitle('other', 'My form'), 'My form');
  assert.throws(() => formTitle('other', ' '), /Type a name/);
});

test('Use this adds a missing coverage and leaves one that is already there', () => {
  const picked = [{ key: 'A', name: 'Dwelling', limit_cents: 25000000, deductible_cents: 100000 }, { key: 'B', name: 'Other', limit_cents: 5000000, deductible_cents: 0 }];
  const first = mergeCoverages([{ key: 'A', name: 'Old', type: 'dwelling', limit_cents: 1, deductible_cents: 2 }], picked, { replace: false });
  assert.deepEqual(first.added, ['B']);
  assert.deepEqual(first.skipped, ['A']);
  assert.equal(first.coverages.find((c) => c.key === 'A').limit_cents, 1);
  assert.equal(first.coverages.find((c) => c.key === 'B').limit_cents, 5000000);
  const again = mergeCoverages(first.coverages, picked, { replace: true });
  assert.deepEqual(again.replaced, ['A', 'B']);
  assert.equal(again.coverages.find((c) => c.key === 'A').limit_cents, 25000000);
  assert.equal(again.coverages.find((c) => c.key === 'A').name, 'Dwelling');
});

test('a coverage with no name or no deductible is not ready to copy', () => {
  assert.throws(() => readyToCopy({ key: 'A', name: '', deductible_cents: 0 }), /name/);
  assert.throws(() => readyToCopy({ key: 'A', name: 'Dwelling', deductible_cents: null }), /deductible/);
  assert.doesNotThrow(() => readyToCopy({ key: 'A', name: 'Dwelling', deductible_cents: 0 }));
});

test('documents list is newest first and the search matches the title', () => {
  const rows = documentationRows({
    photos: [{ id: 1, caption: 'Ridge', at: '2026-01-01T00:00:00.000Z' }],
    documents: [{ id: 2, name: 'Permit', at: '2026-03-01T00:00:00.000Z' }],
    forms: [{ id: 3, title: 'Authorization', at: '2026-02-01T00:00:00.000Z' }],
    notes: [{ id: 4, said: 'Called the desk', at: '2026-04-01T00:00:00.000Z' }],
  });
  assert.deepEqual(rows.map((r) => r.kind), ['note', 'document', 'form', 'photo']);
  assert.deepEqual(documentationRows({ forms: [{ id: 3, title: 'Authorization', at: '2026-02-01' }], notes: [{ id: 4, said: 'Called', at: '2026-04-01' }] }, 'auth').map((r) => r.kind), ['form']);
});

test('hiding money removes every cent figure', () => {
  const out = redactClaim({ claim: { carrier: 'Acme', deductible_cents: 100 }, math: { rcv: 5 }, coverages: [{ key: 'A', name: 'Dwelling', limit_cents: 9, deductible_cents: 1 }] });
  assert.equal(out.money_hidden, true);
  assert.equal(out.math, null);
  assert.equal(out.claim.deductible_cents, null);
  assert.equal(out.claim.carrier, 'Acme');
  assert.equal(out.coverages[0].limit_cents, null);
  assert.equal(out.coverages[0].limit_label, 'hidden');
});
