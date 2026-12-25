// Approval delegation — classification table (pure). The GTM harness and Lead
// Builder write actions get DELIBERATE tiers in src/harness/policy.js
// classifyCall: nothing in these two tools falls through to the
// "unclassified → Tier 3" default by accident any more. Reads are Tier 0 by
// the read rule; reversible internal writes and runner attach/run actions are
// Tier 2; gate overrides, deletes, bulk CRM imports and anything that sends,
// charges, publishes or moves money stay Tier 3.
// Run: node scripts/quiet.mjs -- node --test test/harness.delegation.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

const P = await import('../src/harness/policy.js');

const c = (tool, action) => P.classifyCall({ tool, action, run: true, args: {} });

test('GTM harness actions carry deliberate classifications', () => {
  const t2 = ['create-campaign', 'seed-launch', 'toggle-item', 'save-icp', 'save-signal', 'link-pipeline', 'set-status', 'create-job',
    'attach-runner', 'set-runner-mode', 'run-waterfall', 'run-probe', 'run-measurement', 'run-drafter', 'run-watcher', 'set-item-deps', 'work-next'];
  for (const action of t2) {
    const out = c('grow/gtm-harness', action);
    assert.equal(out.tier, 2, `gtm-harness ${action} = Tier 2, got Tier ${out.tier} (${out.reason})`);
    assert.equal(out.classified_by, 'gtm-harness', `${action} is classified by the explicit table, not a default`);
    assert.ok(out.reason && out.reason.length > 10, `${action} carries a rationale`);
  }
  for (const action of ['override-gate', 'delete-signal']) {
    const out = c('grow/gtm-harness', action);
    assert.equal(out.tier, 3, `gtm-harness ${action} stays Tier 3 deliberately`);
    assert.equal(out.classified_by, 'gtm-harness');
  }
  const unknown = c('grow/gtm-harness', 'frobnicate');
  assert.equal(unknown.tier, 3, 'an unknown GTM action still defaults to Tier 3');
  assert.match(unknown.reason, /unclassified/i, '…and says so — the table is exhaustive, the default is deliberate');
});

test('Lead Builder actions carry deliberate classifications', () => {
  assert.equal(c('grow/lead-builder', 'quote').tier, 0, 'quote stays a read');
  for (const action of ['create-campaign', 'run', 'backfill-contact-locations']) {
    const out = c('grow/lead-builder', action);
    assert.equal(out.tier, 2, `lead-builder ${action} = Tier 2, got Tier ${out.tier} (${out.reason})`);
    assert.equal(out.classified_by, 'lead-builder');
    assert.ok(out.reason && out.reason.length > 10, `${action} carries a rationale`);
  }
  const push = c('grow/lead-builder', 'push-crm');
  assert.equal(push.tier, 3, 'push-crm stays Tier 3 deliberately (bulk import of provider data into the CRM book)');
  assert.equal(push.classified_by, 'lead-builder');
  const unknown = c('grow/lead-builder', 'frobnicate');
  assert.equal(unknown.tier, 3);
  assert.match(unknown.reason, /unclassified/i);
});

test('the delegation decision action itself is Tier 1 (the grant checks live in the policy, not the tier)', () => {
  const out = c('harness/approvals', 'approve-under-grant');
  assert.equal(out.tier, 1);
  assert.equal(out.classified_by, 'harness');
});

test('grantCovers: active window, class, project and amount envelope are all enforced', () => {
  assert.equal(typeof P.grantCovers, 'function', 'grantCovers is exported');
  const now = new Date('2026-12-24T13:00:00Z');
  const grant = {
    id: 'dg_test', revoked_at: null, expires_at: null,
    classes: [{ tool: 'grow/gtm-harness', actions: ['attach-runner', 'run-waterfall'] }],
    project_ids: [2], max_amount_usd: 48.5,
  };
  const ask = (patch = {}) => P.grantCovers(grant, { tool: 'grow/gtm-harness', action: 'attach-runner', projectId: 2, amountUsd: null, now, ...patch });
  assert.equal(ask().covered, true, 'in-class, in-project, active grant covers');
  assert.equal(ask({ action: 'run-drafter' }).covered, false, 'an action outside the class list is not covered');
  assert.equal(ask({ tool: 'grow/lead-builder' }).covered, false, 'a different tool is not covered');
  assert.equal(ask({ projectId: 6 }).covered, false, 'a project outside the grant envelope is not covered');
  assert.equal(ask({ amountUsd: 50 }).covered, false, 'an amount over the grant cap is not covered');
  assert.equal(ask({ amountUsd: 48.5 }).covered, true, 'an amount at the cap is covered');
  assert.equal(P.grantCovers({ ...grant, revoked_at: '2026-12-24T12:00:00Z' }, { tool: 'grow/gtm-harness', action: 'attach-runner', projectId: 2, now }).covered, false, 'a revoked grant covers nothing — revocation is immediate');
  assert.equal(P.grantCovers({ ...grant, expires_at: '2026-12-24T12:00:00Z' }, { tool: 'grow/gtm-harness', action: 'attach-runner', projectId: 2, now }).covered, false, 'an expired grant covers nothing');
  assert.equal(P.grantCovers({ ...grant, project_ids: null }, { tool: 'grow/gtm-harness', action: 'attach-runner', projectId: 99, now }).covered, true, 'project_ids null = any project in the workspace');
});

test('validateDelegationClasses: Tier 3 actions and the decision machinery itself can never be granted', () => {
  assert.equal(typeof P.validateDelegationClasses, 'function', 'validateDelegationClasses is exported');
  assert.equal(P.validateDelegationClasses([{ tool: 'grow/gtm-harness', actions: ['attach-runner'] }]), null, 'a Tier 2 class validates');
  assert.equal(P.validateDelegationClasses([{ tool: 'grow/lead-builder', actions: ['backfill-contact-locations'] }]), null);
  const money = P.validateDelegationClasses([{ tool: 'harness/payouts', actions: ['create'] }]);
  assert.ok(money && money.code === 'grant_covers_tier3', `a money action is refused at grant creation, got ${JSON.stringify(money)}`);
  const send = P.validateDelegationClasses([{ tool: 'crm/conversations', actions: ['send'] }]);
  assert.ok(send && send.code === 'grant_covers_tier3', 'a send action is refused at grant creation');
  const gate = P.validateDelegationClasses([{ tool: 'grow/gtm-harness', actions: ['override-gate'] }]);
  assert.ok(gate && gate.code === 'grant_covers_tier3', 'a gate override is refused at grant creation');
  const self = P.validateDelegationClasses([{ tool: 'harness/approvals', actions: ['approve-under-grant'] }]);
  assert.ok(self && self.code === 'grant_covers_tier3', 'the decision path can never delegate itself');
  const policy = P.validateDelegationClasses([{ tool: 'harness/policy', actions: ['update'] }]);
  assert.ok(policy && policy.code === 'grant_covers_tier3', 'policy changes can never be granted');
  const star = P.validateDelegationClasses([{ tool: 'grow/gtm-harness', actions: ['*'] }]);
  assert.ok(star, 'a wildcard action list is refused — grants name actions explicitly');
});
