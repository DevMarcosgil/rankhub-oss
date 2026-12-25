// GTM Harness — coverage calculator dated sending parameters (playbook §7,
// Dec 23, 2026). The calculator used to assume 25 sends / inbox / day — a
// folklore constant above every sourced figure. Rates are now dated
// parameters that carry their date and source into the result:
//   outlook  2–3/day, as of Dec 21, 2026 (single source, creator claim,
//            not independently verified — the low end is the default)
//   blended  Dobson blended 10–15/day incl. follow-ups (corpus, not
//            per-provider)
//   google   UNVERIFIED — no dated parameter; a user-entered figure is
//   smtp     required and is labeled user-supplied
// No DB. Written failing-first (Dec 23, 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { coverageMath, SENDING_RATES, sendingRateFor } = await import('../src/gtm/engine.js');

test('the dated parameter table carries the playbook §7 figures, dates and sources', () => {
  assert.ok(Array.isArray(SENDING_RATES), 'engine exports the SENDING_RATES table');
  const outlook = sendingRateFor('outlook');
  assert.equal(outlook.low, 2);
  assert.equal(outlook.high, 3);
  assert.equal(outlook.use, 2, 'the low end is the default until re-verified');
  assert.equal(outlook.asOf, '2026-12-21');
  assert.match(outlook.source, /not independently verified/i);
  const blended = sendingRateFor('blended');
  assert.equal(blended.low, 10);
  assert.equal(blended.high, 15);
  assert.match(blended.source, /not per-provider/i);
  for (const key of ['google', 'smtp']) {
    const r = sendingRateFor(key);
    assert.ok(r, `${key} is a known provider`);
    assert.equal(r.use, null, `${key} has NO default rate — UNVERIFIED`);
    assert.match(r.source, /UNVERIFIED/);
  }
});

test('the literal 25/day assumption is gone from the calculator path', () => {
  for (const f of ['src/gtm/engine.js', 'src/tools/gtm-harness.js', 'src/ros/gtm-harness-routes.js']) {
    const src = readFileSync(new URL('../' + f, import.meta.url), 'utf8');
    assert.ok(!/pos\(input\.sendsPerInboxPerDay,\s*25\)/.test(src), `${f}: engine-style 25 fallback still present`);
    assert.ok(!/sends[^\n]*\?\?\s*25/.test(src), `${f}: caller-style ?? 25 sends default still present`);
  }
});

test('Outlook selection produces its dated rate: 30 inboxes × 2/day = 60 sends/day', () => {
  const r = coverageMath({ tam: 3500, contactsPerAccount: 3, inboxes: 30, provider: 'outlook' });
  assert.equal(r.rate.kind, 'parameter');
  assert.equal(r.rate.perDay, 2);
  assert.equal(r.rate.asOf, '2026-12-21');
  assert.equal(r.dailySends, 60);
  assert.equal(r.daysToCover, 175);
  assert.match(r.rateNote, /Dec 21, 2026/, 'the result states the rate with its date');
});

test('blended selection produces the Dobson blended low end: 30 inboxes × 10/day = 300 sends/day', () => {
  const r = coverageMath({ tam: 3500, contactsPerAccount: 3, inboxes: 30, provider: 'blended' });
  assert.equal(r.rate.kind, 'parameter');
  assert.equal(r.rate.perDay, 10);
  assert.equal(r.dailySends, 300);
  assert.equal(r.daysToCover, 35);
  assert.match(r.rateNote, /blended/i);
});

test('an UNVERIFIED provider with no entered figure runs no math and says why', () => {
  const r = coverageMath({ tam: 3500, contactsPerAccount: 3, inboxes: 30, provider: 'google' });
  assert.equal(r.rate.kind, 'unverified');
  assert.equal(r.dailySends, 0);
  assert.equal(r.daysToCover, null);
  assert.match(r.verdict, /UNVERIFIED/);
  assert.match(r.verdict, /user-supplied/);
});

test('an UNVERIFIED provider with an entered figure uses it, labeled user-supplied', () => {
  const r = coverageMath({ tam: 3500, contactsPerAccount: 3, inboxes: 30, provider: 'smtp', sendsPerInboxPerDay: 20 });
  assert.equal(r.rate.kind, 'user');
  assert.equal(r.dailySends, 600);
  assert.equal(r.daysToCover, 18);
  assert.match(r.rateNote, /user-supplied/i);
});

test('no provider and no entered figure assumes NO default rate (never the old 25)', () => {
  const r = coverageMath({ tam: 3500, contactsPerAccount: 3, inboxes: 30 });
  assert.equal(r.dailySends, 0);
  assert.equal(r.daysToCover, null);
  assert.notEqual(r.dailySends, 750, 'the silent 25/day default is gone');
});

test('an explicit figure still wins over a dated parameter and is labeled user-supplied', () => {
  const r = coverageMath({ tam: 3500, contactsPerAccount: 3, inboxes: 30, provider: 'outlook', sendsPerInboxPerDay: 25 });
  assert.equal(r.rate.kind, 'user');
  assert.equal(r.dailySends, 750);
  assert.equal(r.daysToCover, 14);
  assert.match(r.rateNote, /user-supplied/i);
  assert.match(r.rateNote, /Dec 21, 2026/, 'the dated parameter is still quoted next to the override');
});
