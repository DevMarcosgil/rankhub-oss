// test/crm.lane-f.off.test.js - CRM lane F review fixes with every flag at its default (off), no database: the loop step and the
// team-reply wait are in no builder model, tool JSON field list or step form, and a new one is refused on save.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
const wf = await import('../src/crm/workflows.js');

test('flags off: loop is in no model or form, team-reply is not offered, a new one is refused, a stored one is kept', () => {
  for (const k of ['workflowLoop', 'workflowTeamReplyWait', 'workflowRouterGroups']) assert.equal(config.crm[k], false, k);
  const st = wf.builderStatic();
  assert.equal(st.stepFields.loop, undefined);
  assert.equal(st.required.loop, undefined);
  assert.equal(wf.STEP_FIELDS.loop, undefined);
  assert.equal(Object.keys(st.waitModes).includes('until_team_reply'), false);
  assert.equal(wf.STEP_FIELDS.wait.find((f) => f[0] === 'mode')[2].includes('until_team_reply'), false);
  assert.equal(wf.catalogue().actions.some((a) => a.key === 'loop'), false);
  const loop = { trigger: { type: '', filters: {} }, steps: [{ id: 'lp', type: 'loop', config: { mode: 'range', from: '1', to: '3', body: 'a', done: 'end' } }, { id: 'a', type: 'add_contact_tag', config: { tag: 'x' } }] };
  assert.throws(() => wf.validateDefinition(loop, {}), /Unknown step type loop/);
  assert.equal(wf.validateDefinition(loop, { loopsKept: new Set(['lp']) }).steps[0].config.done, 'end', 'a stored loop keeps its settings');
  const wait = { trigger: { type: '', filters: {} }, steps: [{ id: 'w', type: 'wait', config: { mode: 'until_team_reply', timeout_amount: '2', timeout_unit: 'hours' } }] };
  assert.throws(() => wf.validateDefinition(wait, {}), (e) => /Wait mode is/.test(e.message) && !/until_team_reply/.test(e.message));
  assert.equal(wf.validateDefinition(wait, { teamWaitsKept: new Set(['w']) }).steps[0].config.mode, 'until_team_reply');
  const bad = { trigger: { type: '', filters: {} }, steps: [{ id: 'w', type: 'wait', config: { mode: 'nonsense' } }] };
  assert.throws(() => wf.validateDefinition(bad, {}), (e) => /Wait mode is/.test(e.message) && !/until_team_reply/.test(e.message));
});
