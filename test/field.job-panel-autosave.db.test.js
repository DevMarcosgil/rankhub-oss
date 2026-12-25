// test/field.job-panel-autosave.db.test.js — Roofr L5 RX-w1-31 (panel autosave) against the test database: the JSON
// contract the client script (public/field-job-panel-autosave.js) depends on. It posts the claim form and the custom
// fields form to their own actions with format=json; a save must answer the new revision in result.revision (the
// script writes it back into the form), a stale revision must be refused and write nothing, and a whole-form custom
// fields post (cf_form=1) must save and clear exactly like the Save fields button. Fixture names are fake.
// Run alone: node --test --test-concurrency=1 test/field.job-panel-autosave.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (path) => `/${path}?format=json&project=${projectId}`;
  const act = (path, payload) => b.post(url(path), payload);
  const must = async (path, payload) => { const r = await act(path, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, act, must, scope: { workspaceId, projectId, userId } };
}
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}

test('the claim autosave contract: each JSON save answers the new revision; a stale one is refused and writes nothing', async () => {
  const a = await tenant('panel@cs.test');
  const job = await a.must('field/board', { action: 'create', customer_name: 'Pat Fakename' });
  const first = await a.must('field/job', { action: 'save-insurance', job_id: job.id, revision: '0', carrier: 'Fake Mutual', claim_number: 'CLM-1' });
  assert.equal(first.revision, 1, 'the first save answers revision 1 in result.revision');
  // What the script does next: it writes result.revision back into the form and the next save carries it.
  const second = await a.must('field/job', { action: 'save-insurance', job_id: job.id, revision: String(first.revision), carrier: 'Fake Mutual', claim_number: 'CLM-1', adjuster_name: 'Ann Adjuster' });
  assert.equal(second.revision, 2);
  const stale = await a.act('field/job', { action: 'save-insurance', job_id: job.id, revision: String(first.revision), carrier: 'Other Carrier' });
  assert.notEqual(stale.statusCode, 200, 'a stale revision is refused');
  const row = await one('SELECT carrier, adjuster_name FROM field_job_insurance WHERE job_id=?', [job.id]);
  assert.equal(row.carrier, 'Fake Mutual', 'the refused save wrote nothing');
  assert.equal(row.adjuster_name, 'Ann Adjuster');
});

test('the custom fields autosave contract: a whole-form JSON post saves, and a later whole-form post clears an unticked box', async () => {
  const a = await tenant('cf@cs.test');
  const permit = await a.must('field/organize', { action: 'create-field', name: 'Permit #', kind: 'text' });
  const gate = await a.must('field/organize', { action: 'create-field', name: 'Gated', kind: 'checkbox' });
  const job = await a.must('field/board', { action: 'create', customer_name: 'Dana Fakename' });
  const saved = await a.must('field/job', { action: 'set-custom-values', job_id: job.id, cf_form: '1', [`cf_${permit.id}`]: 'P-77', [`cf_${gate.id}`]: '1' });
  assert.equal(saved.changed, 2);
  // Unticked = absent from the post. valueOf stores a blank checkbox as '0' (unchecked), the same
  // as the job-page Save (field.jobs-org.test.js: display 'no', not a deleted row).
  const cleared = await a.must('field/job', { action: 'set-custom-values', job_id: job.id, cf_form: '1', [`cf_${permit.id}`]: 'P-77' });
  assert.equal(cleared.changed, 1, 'only the unticked box changed');
  const left = await one('SELECT value FROM field_job_custom_values WHERE job_id=? AND field_id=?', [job.id, gate.id]);
  assert.equal(left.value, '0', 'an unticked box is stored as unchecked');
});
