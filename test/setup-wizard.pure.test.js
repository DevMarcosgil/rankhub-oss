// Pure tests for the setup wizard logic — no DB. Run:
// node --test test/setup-wizard.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WIZARD_STEPS, STEP_KEYS, emptySteps, parseSteps, wizardProgress,
  nextStepKey, validateStepInput, seatSummary, resumeBanner,
} from '../src/saas/onboarding-wizard.js';

test('wizard has 8 steps (brand added Dec 20, 2026 at position 5), business first, every step skippable by design', () => {
  assert.equal(WIZARD_STEPS.length, 8);
  assert.equal(STEP_KEYS[0], 'business');
  assert.deepEqual(STEP_KEYS, ['business', 'account', 'team', 'services', 'brand', 'money', 'connect', 'first_job']);
  for (const s of WIZARD_STEPS) assert.ok(s.unlocks, s.key + ' names what it unlocks');
});

test('progress counts done and skipped as handled; pending blocks completion', () => {
  const steps = emptySteps();
  assert.equal(wizardProgress(steps).complete, false);
  steps.business.status = 'done';
  steps.team.status = 'skipped';
  const p = wizardProgress(steps);
  assert.equal(p.handled, 2); assert.equal(p.done, 1); assert.equal(p.skipped, 1);
  for (const k of STEP_KEYS) steps[k].status = 'skipped';
  assert.equal(wizardProgress(steps).complete, true);
});

test('nextStepKey walks forward, then wraps to earliest pending', () => {
  const steps = emptySteps();
  assert.equal(nextStepKey(steps), 'business');
  steps.business.status = 'done';
  assert.equal(nextStepKey(steps, 'business'), 'account');
  steps.account.status = 'skipped';
  assert.equal(nextStepKey(steps, 'account'), 'team');
  assert.equal(nextStepKey(steps, 'first_job'), 'team');
  for (const k of STEP_KEYS) steps[k].status = 'done';
  assert.equal(nextStepKey(steps), null);
});

test('parseSteps drops unknown keys and bad statuses', () => {
  const s = parseSteps(JSON.stringify({ business: { status: 'done' }, bogus: { status: 'done' }, team: { status: 'weird' } }));
  assert.equal(s.business.status, 'done');
  assert.equal(s.team.status, 'pending');
  assert.equal('bogus' in s, false);
  assert.equal(parseSteps('not json').business.status, 'pending');
});

test('validate: business tolerates blanks except it never invents a trade', () => {
  const c = validateStepInput('business', { name: 'Acme Roofing', trade: 'not-a-trade', email: '' });
  assert.equal(c.name, 'Acme Roofing');
  assert.equal(c.trade, '');
  assert.throws(() => validateStepInput('business', { email: 'nope' }), /does not look right/);
  const ok = validateStepInput('business', { name: 'Acme', trade: 'roofing' });
  assert.equal(ok.trade, 'roofing');
});

test('validate: team parses emails, rejects bad ones, caps the batch', () => {
  const c = validateStepInput('team', { emails: 'a@x.com, B@y.com\nc@z.com', role: 'admin' });
  assert.deepEqual(c.invites.map((i) => i.email), ['a@x.com', 'b@y.com', 'c@z.com']);
  assert.ok(c.invites.every((i) => i.role === 'admin'));
  assert.throws(() => validateStepInput('team', { emails: 'bad-address' }), /does not look like an email/);
  assert.throws(() => validateStepInput('team', { emails: '', role: 'owner' }), /what these people can do/);
});

test('validate: account only accepts known tiers', () => {
  assert.equal(validateStepInput('account', { plan_tier: 'growth' }).plan_tier, 'growth');
  assert.throws(() => validateStepInput('account', { plan_tier: 'huge' }), /Solo, Growing or Multi-branch/);
});

test('seatSummary: tier caps are soft, agency plan caps are hard', () => {
  const solo = seatSummary({ planTier: 'solo', used: 1, pending: 0 });
  assert.equal(solo.limit, 1); assert.equal(solo.full, true); assert.equal(solo.hard, false);
  const growth = seatSummary({ planTier: 'growth', used: 3, pending: 2 });
  assert.equal(growth.limit, 15); assert.equal(growth.left, 10);
  const hard = seatSummary({ planTier: 'growth', planLimit: 5, used: 5 });
  assert.equal(hard.limit, 5); assert.equal(hard.hard, true); assert.equal(hard.full, true);
});

test('resumeBanner stays quiet until something is handled, and after finish/dismiss', () => {
  assert.equal(resumeBanner(null), null);
  assert.equal(resumeBanner({ steps: emptySteps(), dismissed_at: null, completed_at: null }), null);
  const steps = emptySteps(); steps.business.status = 'done';
  const b = resumeBanner({ steps, dismissed_at: null, completed_at: null });
  assert.equal(b.next, 'account'); assert.equal(b.handled, 1);
  assert.equal(resumeBanner({ steps, dismissed_at: new Date(), completed_at: null }), null);
});
