// test/crm.workflow-w4-2.pure.test.js - no database. GHL parity W4.2 (workflow actions on contacts and the CRM): the round-robin
// order, the money and id parsing, the step registrations and their publish-time checks. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const wf = await import('../src/crm/workflows.js');
const w42 = await import('../src/crm/workflow-w42.js');

test('round robin takes the next person and wraps round', () => {
  assert.equal(w42.nextInRotation([3, 5, 9], null), 3, 'first turn');
  assert.equal(w42.nextInRotation([3, 5, 9], 3), 5);
  assert.equal(w42.nextInRotation([3, 5, 9], 9), 3, 'wraps to the first');
  assert.equal(w42.nextInRotation([3, 5, 9], 77), 3, 'someone who left the list starts the list again');
  assert.equal(w42.nextInRotation([5], 5), 5, 'a rotation of one stays on that person');
  assert.equal(w42.nextInRotation([], 1), null);
  assert.equal(w42.nextInRotation(['x', 0, -2, 4, 4], 4), 4, 'junk and duplicates are ignored');
  assert.deepEqual(w42.rotationIds('12|13, 14  15|x|0'), [12, 13, 14, 15]);
  assert.equal(w42.rotationIds(Array.from({ length: 80 }, (_, i) => i + 1).join('|')).length, 50, 'capped');
});

test('sale amounts become cents and nothing else does', () => {
  assert.equal(w42.dollarsToCents('1200'), 120000);
  assert.equal(w42.dollarsToCents('$1,200.50'), 120050);
  assert.equal(w42.dollarsToCents('0.99'), 99);
  assert.equal(w42.dollarsToCents('12.345'), null);
  assert.equal(w42.dollarsToCents('abc'), null);
  assert.equal(w42.dollarsToCents('-5'), null);
  assert.equal(w42.dollarsToCents(''), null);
});

test('the new steps are live, listed and checked before publishing', () => {
  const a = new Map(wf.catalogue().actions.map((x) => [x.key, x]));
  for (const k of ['add_internal_comment', 'add_affiliate_lead', 'add_affiliate_manual_sale', 'whatsapp_window_check']) assert.equal(a.get(k)?.status, 'live', k);
  assert.equal(a.get('add_internal_comment').category, 'Internal', 'a team-only comment is not held by the customer time window');
  const def = wf.validateDefinition({ trigger: { type: 'contact_created', filters: {} }, steps: [
    { id: 'a', type: 'add_internal_comment', config: { body: 'Call back @Ann Lee', channel: 'sms', junk: 'x' } },
    { id: 'b', type: 'whatsapp_window_check', config: { then: 'a', else: 'a' } },
    { id: 'c', type: 'add_affiliate_manual_sale', config: { affiliate: 'ABC12345', campaign_id: '4', amount: '1200' } },
    { id: 'd', type: 'assign_to_user', config: { mode: 'round_robin', user_ids: '2|3' } }] });
  assert.equal(def.steps.length, 4); assert.equal(def.steps[0].config.junk, undefined);
  assert.deepEqual(wf.stepConfigErrors(def), [], 'round robin needs a rotation, not a single user');
  const bad = wf.stepConfigErrors({ steps: [
    { id: 'a', type: 'add_internal_comment', config: {} },
    { id: 'b', type: 'add_affiliate_lead', config: {} },
    { id: 'c', type: 'add_affiliate_manual_sale', config: { campaign_id: '1' } },
    { id: 'd', type: 'assign_to_user', config: { mode: 'round_robin' } },
    { id: 'e', type: 'assign_to_user', config: { mode: 'fixed' } }] });
  assert.equal(bad.length, 5, JSON.stringify(bad));
  assert.ok(bad.some((e) => /Rotation is empty/.test(e)));
});

test('find a company or a custom record, create another opportunity, and notify the whole team are offered as settings', () => {
  const fields = wf.STEP_FIELDS;
  const find = fields.find_custom_object_record_find_company;
  assert.ok(find.find(([k]) => k === 'by')[2].includes('custom_record'));
  assert.ok(find.some(([k]) => k === 'record_type') && find.some(([k]) => k === 'record_field'));
  assert.ok(fields.create_update_opportunity.some(([k, , kind]) => k === 'allow_multiple' && kind.includes('create_another')));
  const note = fields.internal_notification.map(([k]) => k);
  for (const k of ['who', 'email', 'open']) assert.ok(note.includes(k), k);
  assert.ok(fields.assign_to_user.some(([k, , kind]) => k === 'mode' && kind.includes('round_robin')));
});
