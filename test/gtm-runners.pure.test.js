// GTM Executors Phase 1 — pure half: runner modes + execution gate, the
// claim key (exactly-once), the per-contact cost cap, recipient-local
// quiet hours, and the DNC scrub's ordered decision (D11). No DB, no I/O.
//   node scripts/quiet.mjs -- node --test test/gtm-runners.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

const runners = await import('../src/gtm/runners.js');
const { scrubDecision } = await import('../src/crm/dnc-rules.js');

test('the registry knows one runner in Phase 1 and the three modes', () => {
  assert.deepEqual(runners.MODES, ['manual', 'assisted', 'auto']);
  const def = runners.runnerDef('enrichment-waterfall');
  assert.ok(def, 'enrichment-waterfall is defined');
  assert.deepEqual(def.tiers, ['dataforseo', 'firecrawl', 'emailfind'], 'the waterfall registry carries the email-finding tier (added with the email layer; was the two Phase 1 tiers)');
  assert.equal(runners.runnerDef('nope'), null);
});

test('mode gate: manual never executes, assisted needs the tap, auto runs', () => {
  assert.equal(runners.canExecute('manual', { confirm: true }).ok, false);
  assert.equal(runners.canExecute('manual', {}).ok, false);
  assert.equal(runners.canExecute('assisted', {}).ok, false);
  assert.match(runners.canExecute('assisted', {}).reason, /tap|confirm/i);
  assert.equal(runners.canExecute('assisted', { confirm: true }).ok, true);
  assert.equal(runners.canExecute('auto', {}).ok, true);
  assert.equal(runners.canExecute('bogus', {}).ok, false);
});

test('toE164: US numbers normalize, junk does not', () => {
  assert.equal(runners.toE164('(859) 555-0134'), '+18595550134');
  assert.equal(runners.toE164('1-859-555-0134'), '+18595550134');
  assert.equal(runners.toE164('+44 20 7946 0958'), '+442079460958');
  assert.equal(runners.toE164('123'), '');
  assert.equal(runners.toE164(''), '');
  assert.equal(runners.toE164(null), '');
});

test('claim key: phone first, then email, then contact id, else null', () => {
  assert.equal(runners.claimKeyFor({ phone: '(859) 555-0134', email: 'a@b.co', id: 9 }), '+18595550134');
  assert.equal(runners.claimKeyFor({ phone: '', email: 'Boss@Example.COM', id: 9 }), 'boss@example.com');
  assert.equal(runners.claimKeyFor({ phone: 'x', email: '', id: 9 }), 'contact:9');
  assert.equal(runners.claimKeyFor({}), null);
});

test('cost cap: integer cents per contact, tracked in micro-dollars', () => {
  // Cap of 5 cents = 50_000 micro. Spent 30_000; a 15_000 tier fits, a 25_000 tier does not.
  assert.equal(runners.costAllowed(30000, 15000, 5), true);
  assert.equal(runners.costAllowed(30000, 25000, 5), false);
  assert.equal(runners.costAllowed(0, 50000, 5), true);
  assert.equal(runners.costAllowed(0, 50001, 5), false);
  assert.equal(runners.costAllowed(0, 100, 0), false);
});

test('quiet hours: 10:00–20:00 recipient-local; outside defers; unknown tz cannot defer', () => {
  const at = (iso) => new Date(iso);
  // 15:00Z = 10:00 EST — the window opens, sending allowed.
  assert.equal(runners.quietHoursVerdict('America/New_York', at('2026-12-23T15:00:00Z')).defer, false);
  // 14:59Z = 09:59 EST — still quiet.
  assert.equal(runners.quietHoursVerdict('America/New_York', at('2026-12-23T14:59:00Z')).defer, true);
  // 01:00Z = 20:00 EST — the window has closed.
  assert.equal(runners.quietHoursVerdict('America/New_York', at('2026-12-24T01:00:00Z')).defer, true);
  // 18:00Z = 13:00 EST — midday, allowed.
  assert.equal(runners.quietHoursVerdict('America/New_York', at('2026-12-23T18:00:00Z')).defer, false);
  const unknown = runners.quietHoursVerdict('', at('2026-12-23T14:00:00Z'));
  assert.equal(unknown.defer, false);
  assert.equal(unknown.unknownTz, true);
});

test('scrub decision: the D11 order — first failure wins, quiet hours defer (not block)', () => {
  const base = { e164: '+18595550134', suppressed: false, registered: false, consentGranted: true, quiet: { defer: false } };
  assert.deepEqual(scrubDecision({ ...base, e164: '' }), { verdict: 'block', reason: 'invalid_number' });
  assert.deepEqual(scrubDecision({ ...base, suppressed: true, registered: true }), { verdict: 'block', reason: 'suppressed' });
  assert.deepEqual(scrubDecision({ ...base, registered: true, consentGranted: false }), { verdict: 'block', reason: 'dnc_registry' });
  assert.deepEqual(scrubDecision({ ...base, consentGranted: false, quiet: { defer: true } }), { verdict: 'block', reason: 'no_consent' });
  assert.deepEqual(scrubDecision({ ...base, quiet: { defer: true } }), { verdict: 'defer', reason: 'quiet_hours' });
  assert.deepEqual(scrubDecision(base), { verdict: 'allow', reason: '' });
});
