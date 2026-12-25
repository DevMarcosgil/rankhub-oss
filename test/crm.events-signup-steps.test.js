// test/crm.events-signup-steps.test.js — GHL parity D-A5-106 (flag CRM_EVENTS on): a published workflow on event_registered runs for a
// public sign-up, but a public sign-up sends nothing, texts nothing and calls nothing. The trigger still fires (the run exists), and
// each message or webhook step is logged as blocked. The visitor has no consent row. Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.events-signup-steps.test.js. Names and emails are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const wf = await import('../src/crm/workflows.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); config.crm.events = true; app = await buildApp({ logger: false }); });
after(async () => { config.crm.events = false; await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const wfUrl = (projectId, extra = '') => `/crm/workflows?format=json&project=${projectId}${extra}`;
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'steps@example.com', password: 'longenough123', workspaceName: 'Steps' });
  const p = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'steps.example'])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const must = async (payload) => { const r = await b.post(wfUrl(p), payload); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; };
  return { workspaceId, userId, projectId: p, b, must };
}

// The three steps the spec names: Send Email, Send SMS, and a custom webhook (no URL set, so nothing is configured to call).
const STEPS = [
  { id: 'email1', type: 'draft_email', config: { subject: 'Welcome', body: 'Hello there' } },
  { id: 'sms1', type: 'draft_sms', config: { body: 'See you soon' } },
  { id: 'hook1', type: 'webhook_custom_webhook', config: {} },
];

test('a public sign-up starts the published workflow, and its email, SMS and webhook steps are blocked: nothing is sent, texted or called', async () => {
  const t = await tenant();
  const w = await t.must({ action: 'create-workflow', name: 'Event follow-up' });
  await t.must({ action: 'save-builder', workflow_id: w.id, revision: 1, definition: { trigger: { type: 'event_registered', filters: {} }, steps: STEPS } });
  await t.must({ action: 'publish', workflow_id: w.id });

  const made = await t.b.post(`/api/v1/events?project=${t.projectId}`, { title: 'Open house', time_zone: 'UTC', starts_at: '2030-05-04T18:30', tickets: 'Free', status: 'published' });
  assert.equal(made.statusCode, 200, made.body.slice(0, 200));
  const token = made.json().token;

  // Count any outbound call made while the run goes through: a webhook would reach fetch.
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (...args) => { calls.push(String(args[0])); throw new Error('no network in tests'); };
  try {
    const r = await app.inject({ method: 'POST', url: `/ev/${token}/register`, payload: { name: 'Visitor Vee', email: 'vee@example.com', attendees: '1' } });
    assert.equal(r.statusCode, 303, r.body.slice(0, 200));
    assert.match(r.headers.location, /done=1/);

    const { dispatch, advance } = wf;
    await dispatch(t.workspaceId, { limit: 50 });
    const runs = await q('SELECT id, status, trigger_type FROM crm_workflow_runs WHERE workflow_id=?', [w.id]);
    assert.equal(runs.length, 1, 'the trigger fired: one run for the sign-up');
    assert.equal(runs[0].trigger_type, 'event_registered');
    for (let i = 0; i < 8; i++) { const cur = await one('SELECT status FROM crm_workflow_runs WHERE id=?', [runs[0].id]); if (cur.status === 'done') break; await advance(runs[0].id); }

    const log = await q('SELECT step_id, outcome, detail FROM crm_workflow_step_log WHERE run_id=? ORDER BY seq', [runs[0].id]);
    const byStep = Object.fromEntries(log.map((l) => [l.step_id, l]));
    for (const id of ['email1', 'sms1', 'hook1']) {
      assert.equal(byStep[id]?.outcome, 'blocked', `${id} is blocked: ${JSON.stringify(byStep[id])}`);
      assert.match(byStep[id].detail, /public event sign-up/, `${id} says why in its run log`);
    }
    assert.equal(calls.length, 0, `no outside call was made: ${calls.join(', ')}`);
    assert.equal(Number((await q('SELECT COUNT(*) n FROM crm_messages WHERE workspace_id=?', [t.workspaceId]))[0].n), 0, 'no message row (no email, no text) was made');
    assert.equal(Number((await q('SELECT COUNT(*) n FROM crm_consent WHERE workspace_id=?', [t.workspaceId]))[0].n), 0, 'the visitor has no consent row');
  } finally {
    globalThis.fetch = realFetch;
  }
});
