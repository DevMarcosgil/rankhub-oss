// test/crm.lane-a-pay.pure.test.js - GHL parity lane A (2026-11-13), pure rules: the service fee (GHL-170), the optional-line choice
// (D-A1-148) and the left-out line rule. No database. Expected values are worked by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const px = await import('../src/crm/pay-extras-w64d.js');
const { excludedLine } = await import('../src/crm/payments.js');
const { config } = await import('../src/config.js');

test('lane A flags default off', () => {
  for (const f of ['docMultiSigner', 'docTimeline', 'payRedirect', 'estimateOptionalItems', 'docTemplateShare', 'invoiceServiceFee', 'contractPayNow']) assert.equal(config.crm[f], false, `${f} must default off`);
});

test('GHL-170: fee percent parses to basis points and refuses bad input', () => {
  assert.equal(px.feePercentOf(''), null);
  assert.equal(px.feePercentOf('3'), 300);
  assert.equal(px.feePercentOf('2.9'), 290);
  assert.equal(px.feePercentOf('2.75%'), 275);
  assert.throws(() => px.feePercentOf('31'), /30%/);
  assert.throws(() => px.feePercentOf('abc'), /number like 3/);
  assert.throws(() => px.feePercentOf('1.234'), /number like 3/);
});

test('GHL-170: a rule is all empty (no fee) or has an amount; a name alone is refused', () => {
  assert.deepEqual(px.feeRuleOf({}), { fee_label: null, fee_percent_bp: null, fee_fixed_cents: null });
  assert.throws(() => px.feeRuleOf({ fee_label: 'Card fee' }), /percent, a fixed amount/);
  assert.throws(() => px.feeRuleOf({ fee_percent: '0', fee_fixed: '0' }), /zero is not a fee/);
  assert.deepEqual(px.feeRuleOf({ fee_label: 'Card fee', fee_percent: '3', fee_fixed: '0.30' }), { fee_label: 'Card fee', fee_percent_bp: 300, fee_fixed_cents: '30' });
  assert.equal(px.hasFeeRule({ fee_percent_bp: null, fee_fixed_cents: null }), false);
  assert.equal(px.hasFeeRule({ fee_percent_bp: 300 }), true);
});

test('GHL-170: the fee is the rounded percent of the base plus the fixed part', () => {
  // 3% of $1,234.56 = $37.0368 -> $37.04; plus $0.30 = $37.34
  assert.equal(px.feeCents(123456n, { fee_percent_bp: 300, fee_fixed_cents: '30' }), 3734n);
  // 2.5% of $0.10 = 0.25 cents -> 0 (half up); fixed only
  assert.equal(px.feeCents(10n, { fee_percent_bp: 250, fee_fixed_cents: null }), 0n);
  assert.equal(px.feeCents(0n, { fee_percent_bp: null, fee_fixed_cents: '500' }), 500n);
  // half up: 3% of $0.50 = 1.5 cents -> 2
  assert.equal(px.feeCents(50n, { fee_percent_bp: 300 }), 2n);
  assert.equal(px.feeText({ fee_percent_bp: 290, fee_fixed_cents: '30' }), '2.9% + $0.30');
  assert.equal(px.feeText({ fee_percent_bp: 300 }), '3%');
});

test('D-A1-148: chosen ids come from option_<id> boxes or a list, and nothing else', () => {
  assert.deepEqual([...px.chosenIds({ option_12: '1', option_13: '0', option_x: '1', other: '1' })], [12]);
  assert.deepEqual([...px.chosenIds({ options: ['4', '5', 'bad', '-1'] })].sort(), [4, 5]);
  assert.deepEqual([...px.chosenIds({ options: '7,8' })].sort(), [7, 8]);
  assert.equal(px.chosenIds({}).size, 0);
});

test('D-A1-148: only an optional line that is not ticked is left out', () => {
  assert.equal(excludedLine({ is_optional: 0, optional_selected: 0 }), false);
  assert.equal(excludedLine({}), false, 'a line from before the migration counts');
  assert.equal(excludedLine({ is_optional: 1, optional_selected: 1 }), false);
  assert.equal(excludedLine({ is_optional: 1, optional_selected: 0 }), true);
});
