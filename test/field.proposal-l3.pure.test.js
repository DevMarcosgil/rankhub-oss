// test/field.proposal-l3.pure.test.js — Roofr lane L3 (proposal builder), no database: the preview gate, the signature and
// initials pills of a text section, per-photo captions, and the page-hide list of an attached PDF. Pure: no database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const S = await import('../src/field/proposal-sections.js');
const { previewGate } = await import('../src/field/proposal-preview.js');
const { editsFromInput, editsOf } = await import('../src/field/proposals.js');

test('RX-w8-30 preview gate: names what is missing, nothing when the proposal can be shown', () => {
  const ok = { customer: { name: 'Pat Example' }, job: { customer_name: 'Pat Example' }, options: [{ key: 'good', label: 'Good', ready: true }] };
  assert.deepEqual(previewGate(ok), []);
  assert.deepEqual(previewGate({ ...ok, customer: { name: '' }, job: { customer_name: '' } }), ['The customer needs a name (Customer card above).']);
  const bad = previewGate({ ...ok, options: [{ key: 'good', label: 'Good', ready: false, incomplete: ['no cost on Underlayment'] }, { key: 'better', label: 'Better', ready: true }] });
  assert.deepEqual(bad, ['Good is not priced yet: no cost on Underlayment.']);
  assert.deepEqual(previewGate({ ...ok, options: [] }), ['The proposal has no options.']);
});

test('initialsOf: first letter of the first and last word, upper case', () => {
  assert.equal(S.initialsOf('Jane Doe'), 'JD');
  assert.equal(S.initialsOf('  jane  q.  public '), 'JP');
  assert.equal(S.initialsOf('Cher'), 'C');
  assert.equal(S.initialsOf(''), '');
  assert.equal(S.initialsOf(null), '');
});

test('RX-w8-07 pills: the four tokens fill from the signers; unsigned they stay a labelled blank', () => {
  const text = 'I accept.\n{{customer_signature}}\n{{ customer_initials }} {{cosigner_signature}} {{cosigner_initials}} {{customer}}';
  const fmt = v => `on ${v}`;
  const blank = S.fillPills(text, {});
  assert.match(blank, /Customer signature: _{6,}/);
  assert.match(blank, /Customer initials: _{3,}/);
  assert.match(blank, /Co-signer signature: _{6,}/);
  assert.match(blank, /\{\{customer\}\}/, 'a merge tag that is not a pill is left alone');
  const one = S.fillPills(text, { customer: { name: 'Pat Example', signed_at: '2026-11-01' }, fmt });
  assert.match(one, /Customer signature: Pat Example, on 2026-11-01/);
  assert.match(one, /Customer initials: PE/);
  assert.match(one, /Co-signer signature: _{6,}/, 'the co-signer has not signed yet');
  const both = S.fillPills(text, { customer: { name: 'Pat Example', signed_at: 'a' }, cosigner: { name: 'Lee Example', signed_at: 'b' }, fmt });
  assert.match(both, /Co-signer signature: Lee Example, on b/);
  assert.match(both, /Co-signer initials: LE/);
});

test('RX-w8-07 withPills: only text sections change and the stored list is not mutated', () => {
  const list = [{ id: 'cover', type: 'cover', name: 'Cover', visible: true }, { id: 't1', type: 'text', name: 'Accept', visible: true, content: 'Sign: {{customer_signature}}' }];
  const out = S.withPills(list, { customer: { name: 'Pat Example', signed_at: 'x' }, fmt: v => v });
  assert.equal(out[0], list[0]);
  assert.match(out[1].content, /Pat Example, x/);
  assert.equal(list[1].content, 'Sign: {{customer_signature}}');
});

test('RX-w8-07 pills are offered to the editor with a label each', () => {
  assert.deepEqual(S.PILLS.map(p => p[0]), ['customer_signature', 'cosigner_signature', 'customer_initials', 'cosigner_initials']);
  assert.ok(S.PILLS.every(p => p[1].length > 4));
});

test('RX-w8-08 captions: typed per photo, trimmed, blank removes, other photos keep theirs', () => {
  const got = S.captionsFromInput({ caption__12: '  North slope, before  ', caption__13: '', caption__x: 'ignored', caption__14: 'a\u0000b' }, { 13: 'old', 15: 'kept' });
  assert.deepEqual(got, { 12: 'North slope, before', 14: 'ab', 15: 'kept' });
  assert.equal(S.captionsFromInput({ caption__1: 'x'.repeat(300) })[1].length, 160);
  assert.deepEqual(S.captionsFromInput({}, { 4: 'same' }), { 4: 'same' });
  assert.deepEqual(S.captionsOf({ settings: { photo_captions: { 7: 'Gutter' } } }), { 7: 'Gutter' });
  assert.deepEqual(S.captionsOf(null), {});
});

test('RX-w8-08 captions ride in option_edits.settings and survive an unrelated edit', () => {
  const a = editsFromInput({ caption__5: 'Ridge' }, null);
  assert.deepEqual(a.settings.photo_captions, { 5: 'Ridge' });
  const b = editsFromInput({ setting__show_line_subtotals: '0' }, JSON.stringify(a));
  assert.deepEqual(b.settings.photo_captions, { 5: 'Ridge' });
  const c = editsFromInput({ caption__5: '' }, JSON.stringify(b));
  assert.equal(c.settings.photo_captions, undefined);
  assert.equal(editsOf(JSON.stringify(a)).settings.photo_captions[5], 'Ridge');
});

test('RX-w8-10 attached PDF: hidden pages parse to a sorted list inside the page count; hiding every page is refused', () => {
  assert.deepEqual(S.excludedPagesOf('3, 1,3, 9, x, 0', 4), [1, 3]);
  assert.deepEqual(S.excludedPagesOf('', 4), []);
  assert.deepEqual(S.excludedPagesOf(null, 4), []);
  assert.deepEqual(S.excludedPagesOf([2, '4'], 4), [2, 4]);
  assert.throws(() => S.excludedPagesOf('1,2', 2), /at least one page/);
  assert.deepEqual(S.keptPages(4, [2, 3]), [0, 3]);
});

test('RX-w8-07 withPills leaves a missing list alone, and signersFrom assigns roles by the co-signer name, not by who signed first', () => {
  assert.equal(S.withPills(undefined, {}), undefined);
  assert.equal(S.withPills(null, {}), null);
  const sigs = [{ signer_name: 'Lee Example', signed_at: 'a' }, { signer_name: 'Pat Example', signed_at: 'b' }];
  const s = S.signersFrom('lee example', sigs);
  assert.equal(s.cosigner.name, 'Lee Example'); assert.equal(s.customer.name, 'Pat Example');
  const none = S.signersFrom('', [{ signer_name: 'Pat Example', signed_at: 'a' }]);
  assert.equal(none.customer.name, 'Pat Example'); assert.equal(none.cosigner, null);
});
