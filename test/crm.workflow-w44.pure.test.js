// test/crm.workflow-w44.pure.test.js - no database. GHL parity W4.4: notes on a step and on the workflow (kept only with the flag),
// the per-step problem list behind the Resolve errors panel, the flags, and the
// Issue Certificate step's publish checks and its switch-on. Invented data only; nothing leaves the process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { config } = await import('../src/config.js');
const wf = await import('../src/crm/workflows.js');
const w44 = await import('../src/crm/workflow-w44.js');
const mem = await import('../src/memberships/workflow.js');

const FLAGS = ['workflowNotes', 'workflowResolveErrors', 'workflowIssueCertificate', 'workflowShortcuts', 'workflowSwitcher', 'workflowPanelResize'];
const reset = () => { for (const k of FLAGS) config.crm[k] = false; };

test('W4.4 flags exist and default off', () => {
  reset();
  for (const k of FLAGS) assert.equal(config.crm[k], false, k);
});

test('notes: a step note and a workflow note are kept only with the notes flag; the old save drops them', () => {
  reset();
  const def = { trigger: { type: '', filters: {} }, notes: 'Team: check the offer first', steps: [{ id: 'a1', type: 'add_note', config: { body: 'Hi' }, note: 'Why we add this' }] };
  let out = wf.validateDefinition(def);
  assert.equal(out.steps[0].note, undefined);
  assert.equal(out.notes, undefined);
  config.crm.workflowNotes = true;
  out = wf.validateDefinition(def);
  assert.equal(out.steps[0].note, 'Why we add this');
  assert.equal(out.notes, 'Team: check the offer first');
  reset();
});

test('notes are clipped: 1000 characters on a step, 4000 on the workflow, and blank notes are not kept', () => {
  reset();
  config.crm.workflowNotes = true;
  const out = wf.validateDefinition({ trigger: { type: '', filters: {} }, notes: 'n'.repeat(5000), steps: [{ id: 'a1', type: 'add_note', config: { body: 'Hi' }, note: 'x'.repeat(2000) }, { id: 'a2', type: 'add_note', config: { body: 'Hi' }, note: '   ' }] });
  assert.equal(out.notes.length, 4000);
  assert.equal(out.steps[0].note.length, 1000);
  assert.equal(out.steps[1].note, undefined);
  reset();
});

test('problem list: one entry per unfinished step, with the step id and its number; disabled steps are skipped', () => {
  const def = { trigger: { type: '', filters: {} }, steps: [
    { id: 's1', type: 'add_note', config: {} },
    { id: 's2', type: 'add_note', config: { body: 'Hello' } },
    { id: 's3', type: 'add_note', config: {}, disabled: true },
    { id: 's4', type: 'draft_email', config: { body: 'Text' } },
  ] };
  const list = w44.problemList(def, wf.stepConfigErrors);
  assert.ok(list.length >= 2, JSON.stringify(list));
  const s1 = list.filter((p) => p.step_id === 's1');
  assert.equal(s1.length >= 1, true);
  assert.equal(s1[0].index, 1);
  assert.match(s1[0].message, /^Step 1 \(/);
  assert.match(s1[0].message, /is empty$/);
  const s4 = list.filter((p) => p.step_id === 's4');
  assert.equal(s4[0].index, 4);
  assert.match(s4[0].message, /^Step 4 \(/);
  assert.equal(list.some((p) => p.step_id === 's2' || p.step_id === 's3'), false);
});

test('problem list is empty for a finished definition', () => {
  assert.deepEqual(w44.problemList({ trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'add_note', config: { body: 'Hello' } }] }, wf.stepConfigErrors), []);
});

test('Issue Certificate: off, the step type is unknown and not in the catalogue; on, it is live and needs a course', () => {
  reset();
  assert.equal(wf.stepKind('issue_certificate'), null);
  assert.equal(wf.catalogue().actions.some((a) => a.key === 'issue_certificate'), false);
  assert.throws(() => wf.validateDefinition({ trigger: { type: '', filters: {} }, steps: [{ id: 'c1', type: 'issue_certificate', config: {} }] }), /Unknown step type/);
  config.crm.workflowIssueCertificate = true;
  assert.equal(wf.stepKind('issue_certificate').status, 'live');
  assert.equal(wf.catalogue().actions.some((a) => a.key === 'issue_certificate'), true);
  assert.ok(wf.stepConfigErrors({ steps: [{ id: 'c1', type: 'issue_certificate', config: {} }] }).some((e) => /Course.*is empty/.test(e)));
  assert.ok(wf.stepConfigErrors({ steps: [{ id: 'c1', type: 'issue_certificate', config: { course_id: 'abc' } }] }).some((e) => /whole number/.test(e)));
  assert.deepEqual(wf.stepConfigErrors({ steps: [{ id: 'c1', type: 'issue_certificate', config: { course_id: '7' } }] }), []);
  reset();
});

test('Issue Certificate: the membership runner only acts on it with the flag', () => {
  reset();
  assert.equal(mem.issueCertificateOn(), false);
  config.crm.workflowIssueCertificate = true;
  assert.equal(mem.issueCertificateOn(), true);
  reset();
});

// ---------- fixes after the security review (fix 4, 5) ----------
test('stripNotes takes out the workflow note and every step note and keeps the rest; carryNotes restores stored notes only where missing', async () => {
  const { stripNotes, carryNotes } = w44;
  const def = { notes: 'team', trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'add_note', config: { body: 'Hi' }, note: 'why' }, { id: 's2', type: 'add_note', config: { body: 'Yo' } }] };
  const stripped = stripNotes(def);
  assert.equal(JSON.stringify(stripped).includes('team'), false);
  assert.equal(JSON.stringify(stripped).includes('"why"'), false);
  assert.equal(stripped.steps[0].config.body, 'Hi');
  assert.equal(def.notes, 'team', 'the input is not changed');
  const incoming = { trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'add_note', config: { body: 'Hi, edited' } }, { id: 's3', type: 'add_note', config: { body: 'new' } }] };
  const carried = carryNotes(incoming, def);
  assert.equal(carried.notes, 'team');
  assert.equal(carried.steps[0].note, 'why');
  assert.equal(carried.steps[1].note, undefined, 'a new step gets no note from another step');
  assert.equal(carried.steps[0].config.body, 'Hi, edited');
});

test('portable (the snapshot and bundle export) carries no notes', async () => {
  const admin = await import('../src/crm/workflow-admin.js');
  const out = admin.portable({ notes: 'export secret note', trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'add_note', config: { body: 'Hi' }, note: 'export secret step' }] });
  const text = JSON.stringify(out);
  assert.equal(text.includes('export secret'), false, text);
  assert.ok(text.includes('"Hi"'), 'the step itself is still exported');
});
