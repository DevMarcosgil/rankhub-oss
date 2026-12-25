// GHL parity W8.5: the pure affiliate rules (limits, steps, per-affiliate rates, payout methods) and the MCP mapping of the new
// Affiliate Manager tools. No database. Example numbers only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../src/crm/affiliate-rules.js';
import { toRestCall, MCP_TOOLS } from '../src/api/mcp-tools.js';

const throws = (fn, status, re) => { try { fn(); } catch (e) { assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return; } assert.fail('expected an error'); };
const base = { event: 'sale', recurring: 1, commission_kind: 'percent', percent_bp: 1000 };

test('normalizeLimits: blank means none; the limit and step need a recurring sale campaign', () => {
  assert.deepEqual(A.normalizeLimits({}, { ...base, recurring: 0 }), { max_months: null, step_after_months: null, step_percent_bp: null, level_up_after_sales: null });
  assert.equal(A.normalizeLimits({ max_months: '12' }, base).max_months, 12);
  throws(() => A.normalizeLimits({ max_months: '12' }, { ...base, recurring: 0 }), 400, /pays on every payment/);
  throws(() => A.normalizeLimits({ max_months: '0' }, base), 400, /whole number from 1 to 120/);
  throws(() => A.normalizeLimits({ max_months: '121' }, base), 400);
  throws(() => A.normalizeLimits({ max_months: '3.5' }, base), 400);
  const s = A.normalizeLimits({ max_months: '12', step_after_months: '6', step_percent: '7.5' }, base);
  assert.deepEqual([s.max_months, s.step_after_months, s.step_percent_bp], [12, 6, 750]);
  throws(() => A.normalizeLimits({ step_after_months: '6' }, base), 400, /new rate/);
  throws(() => A.normalizeLimits({ step_percent: '5' }, base), 400, /Set the month/);
  throws(() => A.normalizeLimits({ max_months: '6', step_after_months: '6', step_percent: '5' }, base), 400, /before the month limit/);
  throws(() => A.normalizeLimits({ step_after_months: '2', step_percent: '5' }, { ...base, commission_kind: 'flat' }), 400, /percent commission/);
  assert.equal(A.normalizeLimits({ level_up_after_sales: '10' }, base).level_up_after_sales, 10);
  throws(() => A.normalizeLimits({ level_up_campaign_id: '4' }, base), 400, /customers/);
});

test('monthsBetween counts whole calendar months; a month counts once its day has come round', () => {
  assert.equal(A.monthsBetween('2026-10-01T12:00:00Z', '2026-11-01T12:00:00Z'), 1);
  assert.equal(A.monthsBetween('2026-10-15T12:00:00Z', '2026-11-14T12:00:00Z'), 0, 'the 15th has not come round yet');
  assert.equal(A.monthsBetween('2026-10-15T12:00:00Z', '2026-11-15T12:00:00Z'), 1);
  assert.equal(A.monthsBetween('2025-11-01T12:00:00Z', '2026-11-01T12:00:00Z'), 12);
  assert.equal(A.monthsBetween('2026-11-11T12:00:00Z', '2026-11-11T13:00:00Z'), 0);
  assert.equal(A.monthsBetween('nonsense', '2026-11-11'), 0);
});

test('overLimit and rateFor: the limit ends the commissions; the step changes the percent; a per-affiliate rate replaces both', () => {
  const c = { ...base, max_months: 3, step_after_months: 1, step_percent_bp: 500 };
  assert.equal(A.overLimit(c, 2), false);
  assert.equal(A.overLimit(c, 3), true);
  assert.equal(A.overLimit({ ...c, recurring: 0 }, 9), false, 'a one-time campaign has no month limit');
  assert.equal(A.rateFor(c, null, 0).percent_bp, 1000);
  assert.equal(A.rateFor(c, null, 1).percent_bp, 500);
  assert.equal(A.rateFor(c, { rate_kind: 'percent', rate_percent_bp: 2500 }, 4).percent_bp, 2500, 'the affiliate rate replaces the step');
  const flat = A.rateFor(c, { rate_kind: 'flat', rate_flat_cents: 750 }, 0);
  assert.equal(A.commissionCents(flat, 99999), 750);
  assert.equal(A.commissionCents(A.rateFor(c, null, 0), 10000), 1000);
  assert.equal(A.commissionCents(A.rateFor(c, null, 1), 10000), 500);
  assert.equal(A.commissionCents(A.rateFor(c, { rate_kind: 'percent', rate_percent_bp: 2500 }, 1), 10000), 2500);
});

test('overrideFor: blank clears; percent and flat are checked; a lead pays flat only', () => {
  assert.deepEqual(A.overrideFor({ event: 'sale' }, { rate_kind: '' }), { rate_kind: null, rate_percent_bp: null, rate_flat_cents: null });
  assert.deepEqual(A.overrideFor({ event: 'sale' }, { rate_kind: 'percent', percent: '12.5' }), { rate_kind: 'percent', rate_percent_bp: 1250, rate_flat_cents: null });
  assert.deepEqual(A.overrideFor({ event: 'sale' }, { rate_kind: 'flat', flat_amount: '7.50' }), { rate_kind: 'flat', rate_percent_bp: null, rate_flat_cents: 750 });
  throws(() => A.overrideFor({ event: 'lead' }, { rate_kind: 'percent', percent: '5' }), 400, /flat amount/);
  throws(() => A.overrideFor({ event: 'sale' }, { rate_kind: 'flat', flat_amount: '0' }), 400);
  throws(() => A.overrideFor({ event: 'sale' }, { rate_kind: 'other' }), 400);
  throws(() => A.overrideFor({ event: 'sale' }, { rate_kind: 'percent', percent: '150' }), 400);
});

test('parseMethods and methodAllowed: only known methods; an empty list allows all', () => {
  assert.equal(A.parseMethods(['Check', 'zelle', 'check']), 'check,zelle');
  assert.equal(A.parseMethods(''), '');
  throws(() => A.parseMethods('check,bitcoin'), 400, /bitcoin/);
  assert.equal(A.methodAllowed(null, 'cash'), true);
  assert.equal(A.methodAllowed({ payout_methods: '' }, 'cash'), true);
  assert.equal(A.methodAllowed({ payout_methods: 'check,zelle' }, 'cash'), false);
  assert.equal(A.methodAllowed({ payout_methods: 'check,zelle' }, 'zelle'), true);
});

test('MCP: with CRM_AFFILIATE_W85_ENABLED unset, the affiliate read tool is not listed and is not answered; no affiliate write tool exists', () => {
  assert.equal(process.env.CRM_AFFILIATE_W85_ENABLED, undefined, 'this file runs with the flag unset');
  const names = MCP_TOOLS.map((t) => t.name);
  assert.equal(names.includes('crm_affiliates'), false);
  assert.equal(names.filter((n) => n.startsWith('crm_affiliate')).length, 0, 'no affiliate write tool (owner or admin only; API keys are never admin)');
  const answered = toRestCall('crm_affiliates', { project: 3, tab: 'affiliates' });
  assert.ok(answered === null || Boolean(answered.local), 'an unknown tool is not sent to the page');
});
