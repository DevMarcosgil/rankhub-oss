// test/crm.workflow-w43.db.test.js - GHL parity W4.3 against the test database (CI): remove from several workflows, the recurring and
// condition waits, the event start a wait reads, Cc and Bcc on the workflow email, attachment URLs on the workflow text, the custom
// webhook step (its owner-only save, the header masking, the queued request), and the products merge field. Invented data only;
// nothing is sent. Every read and write is also tried from a second workspace where it matters.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');
const waits = await import('../src/crm/workflow-waits.js');
const admin = await import('../src/crm/workflow-admin.js');
const { EventEmitter } = await import('node:events');

const FLAGS = ['customWebhook', 'workflowRemoveMany', 'workflowRecurringWait', 'workflowConditionWait', 'workflowEventStart', 'workflowEmailOptions', 'workflowSmsMedia', 'workflowOrderProducts'];
before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => {
  for (const k of FLAGS) config.crm[k] = false;
  await closePool();
});
beforeEach(async () => {
  await resetTables();
  for (const k of FLAGS) config.crm[k] = false;
});
const withFlags = (...keys) => { for (const k of keys) config.crm[k] = true; };

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const contact = (name, email2, extra = {}) => tx((db) => createContact(db, scope, { name, email: email2, ...extra }));
  const run = (extra = {}) => ({ id: 1, seq: 0, workspace_id: workspaceId, project_id: projectId, workflow_id: 5, contact_id: null, company_id: null, record_id: null, context: '{}', ...extra });
  const go = (r, type, config2, { dry = false, id = 's1' } = {}) => tx((db) => wf.executeStep(db, scope, r, { id, type, config: config2 }, { steps: [{ id, type, config: config2 }, { id: 'y' }, { id: 'n' }] }, { dry }));
  const workflow = async (name, p = projectId) => (await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published','{}','manual')", [workspaceId, p, name])).insertId;
  const enrol = async (wid, contactId, p = projectId) => q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, status, context) VALUES (?,?,?,0,?,?,'manual','active','{}')", [workspaceId, p, wid, contactId, `t:${wid}:${contactId}:${Math.random()}`]);
  return { workspaceId, projectId, userId, scope, contact, run, go, workflow, enrol };
}
const count = async (sql, args = []) => Number((await one(sql, args)).n);

test('remove from workflow: the old step without the flag; with it, the chosen enrollments only, in this project only', async () => {
  const a = await tenant('w43-rm@example.com');
  const c = await a.contact('Ann Ray', 'ann.ray@example.com');
  const w1 = await a.workflow('One'); const w2 = await a.workflow('Two'); const w3 = await a.workflow('Three');
  const other = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other', 'other.example']);
  const wOther = await a.workflow('Elsewhere', other.insertId);
  for (const w of [w1, w2, w3]) await a.enrol(w, c.id);
  await a.enrol(wOther, c.id, other.insertId);
  // flag off: the scope is ignored and the step is the old one (this workflow ends)
  const off = await a.go(a.run({ workflow_id: w1, contact_id: c.id }), 'remove_from_workflow', { scope: 'all' });
  assert.equal(off.outcome, 'end');
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE contact_id=? AND status='cancelled'", [c.id]), 0, 'nothing else cancelled');
  withFlags('workflowRemoveMany');
  // several: only w2 (w1 and w3 stay)
  const several = await a.go(a.run({ workflow_id: w1, contact_id: c.id }), 'remove_from_workflow', { scope: 'several', workflow_ids: String(w2) });
  assert.equal(several.outcome, 'ok');
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE contact_id=? AND workflow_id=? AND status='cancelled'", [c.id, w2]), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE contact_id=? AND workflow_id=? AND status='active'", [c.id, w3]), 1);
  // all but this one: w3 cancelled, w1 kept
  const butCurrent = await a.go(a.run({ workflow_id: w1, contact_id: c.id }), 'remove_from_workflow', { scope: 'all_but_current' });
  assert.equal(butCurrent.outcome, 'ok');
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE contact_id=? AND workflow_id=? AND status='active'", [c.id, w1]), 1, 'this workflow kept');
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE contact_id=? AND workflow_id=? AND status='cancelled'", [c.id, w3]), 1);
  // several with a workflow from another project: refused for that one, the project's own runs are untouched
  const foreign = await a.go(a.run({ workflow_id: w1, contact_id: c.id }), 'remove_from_workflow', { scope: 'several', workflow_ids: String(wOther) });
  assert.equal(foreign.outcome, 'skipped');
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=? AND status='active'", [wOther]), 1, 'the other project is untouched');
  // all: every enrollment in this project, including this one, ends
  const all = await a.go(a.run({ workflow_id: w1, contact_id: c.id }), 'remove_from_workflow', { scope: 'all' });
  assert.equal(all.outcome, 'end');
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE contact_id=? AND project_id=? AND status IN ('active','waiting')", [c.id, a.projectId]), 0);
});

test('recurring wait: parks until the next time with the flag; carries on without it', async () => {
  const a = await tenant('w43-rec@example.com');
  const c = await a.contact('Bea Lin', 'bea.lin@example.com');
  const cfg = { mode: 'recurring', recur: 'weekly', weekdays: 'mon|wed|fri', at_time: '09:00' };
  const off = await a.go(a.run({ contact_id: c.id }), 'wait', cfg);
  assert.equal(off.outcome, 'skipped');
  assert.match(off.detail, /CRM_WORKFLOW_RECURRING_WAIT/);
  withFlags('workflowRecurringWait');
  const on = await a.go(a.run({ contact_id: c.id }), 'wait', cfg);
  assert.equal(on.outcome, 'wait');
  assert.ok(on.waitUntil.getTime() > Date.now(), 'resumes in the future');
  assert.equal(waits.nextRecurringAt(cfg, Date.now(), 'UTC') !== null, true);
});

test('set event start stores the start; a wait on it resumes at that instant', async () => {
  const a = await tenant('w43-evt@example.com');
  const c = await a.contact('Cal Dunn', 'cal.dunn@example.com');
  // Wall time in the workspace zone, far enough ahead that until_date still parks as 'wait' (a hard-coded
  // 2026-11-20 14:30 was already in the past by 2026-11-25 and the step returned 'ok').
  const ahead = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const at = `${ahead.getFullYear()}-${pad(ahead.getMonth() + 1)}-${pad(ahead.getDate())} 14:30`;
  const set = await a.go(a.run({ contact_id: c.id }), 'set_event_start', { at });
  assert.equal(set.outcome, 'skipped', 'off without the flag');
  withFlags('workflowEventStart');
  const setOn = await a.go(a.run({ contact_id: c.id }), 'set_event_start', { at });
  assert.equal(setOn.outcome, 'ok');
  assert.ok(setOn.vars?.event_start, 'the start is stored as a run variable');
  const bad = await a.go(a.run({ contact_id: c.id }), 'set_event_start', { at: '2026-02-30' });
  assert.equal(bad.outcome, 'skipped');
  const ctx = JSON.stringify({ vars: { event_start: setOn.vars.event_start } });
  const w = await a.go(a.run({ contact_id: c.id, context: ctx }), 'wait', { mode: 'until_date', date_field: 'var.event_start' });
  assert.equal(w.outcome, 'wait');
  assert.equal(w.waitUntil.getTime(), Date.parse(setOn.vars.event_start));
});

test('condition wait: parks with a deadline and a re-check; a condition that already holds carries on', async () => {
  const a = await tenant('w43-cond@example.com');
  const c = await a.contact('Dev Ota', 'dev.ota@example.com');
  const cfg = { mode: 'until_condition', field: 'tag', op: 'has', value: 'vip', timeout_amount: '2', timeout_unit: 'hours', timeout_to: '' };
  const off = await a.go(a.run({ contact_id: c.id }), 'wait', cfg);
  assert.equal(off.outcome, 'skipped');
  withFlags('workflowConditionWait');
  const parked = await a.go(a.run({ contact_id: c.id }), 'wait', cfg);
  assert.equal(parked.outcome, 'wait');
  assert.equal(parked.waitFor.event, waits.CONDITION_EVENT);
  assert.ok(parked.ctx.wait_deadline > Date.now(), 'the deadline is kept on the run');
  assert.ok(parked.waitUntil.getTime() <= parked.ctx.wait_deadline, 'the first re-check is no later than the deadline');
  await q("INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,'vip')", [a.workspaceId, c.id]);
  const holds = await a.go(a.run({ contact_id: c.id }), 'wait', cfg);
  assert.equal(holds.outcome, 'ok', 'already true: carried on');
});

test('Cc and Bcc on the workflow email: stored as drafted with the flag, at most five each', async () => {
  const a = await tenant('w43-cc@example.com');
  const c = await a.contact('Eli Park', 'eli.park@example.com');
  const cfg = { subject: 'Hi', body: 'Hello {{contact.first_name}}', cc: 'a@partner.example, b@partner.example', bcc: 'c@partner.example' };
  const noFlag = await a.go(a.run({ contact_id: c.id }), 'draft_email', cfg);
  assert.equal(noFlag.outcome, 'blocked');
  const row0 = await one("SELECT cc, bcc FROM crm_messages WHERE workspace_id=? AND source_type='workflow' ORDER BY id DESC LIMIT 1", [a.workspaceId]);
  assert.equal(row0.cc, '', 'no copies without the flag');
  withFlags('workflowEmailOptions');
  const withFlag = await a.go(a.run({ contact_id: c.id }), 'draft_email', cfg);
  assert.equal(withFlag.outcome, 'blocked', 'still a draft: nothing is sent from a test');
  const row = await one("SELECT cc, bcc FROM crm_messages WHERE workspace_id=? AND source_type='workflow' ORDER BY id DESC LIMIT 1", [a.workspaceId]);
  assert.equal(row.cc, 'a@partner.example,b@partner.example');
  assert.equal(row.bcc, 'c@partner.example');
  const six = await a.go(a.run({ contact_id: c.id }), 'draft_email', { ...cfg, cc: '1@p.example,2@p.example,3@p.example,4@p.example,5@p.example,6@p.example' });
  assert.equal(six.outcome, 'skipped');
  assert.match(six.detail, /at most 5/);
});

test('a Cc address that failed the email check stops the send inside deliver(), before any provider call', async () => {
  const a = await tenant('w43-ccdeliver@example.com');
  const c = await a.contact('Fay Gale', 'fay.gale@example.com');
  withFlags('workflowEmailOptions');
  await a.go(a.run({ contact_id: c.id }), 'draft_email', { subject: 'S', body: 'B', cc: 'bounced@partner.example' });
  const m = await one("SELECT id FROM crm_messages WHERE workspace_id=? AND source_type='workflow' ORDER BY id DESC LIMIT 1", [a.workspaceId]);
  // the main recipient passes its own checks first (consent granted for this address), so the Cc check is the one that stops it
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'granted',0,'test')", [c.id, a.workspaceId, a.projectId, 'fay.gale@example.com']);
  await q("INSERT INTO crm_email_validations (workspace_id, project_id, address, result, reason) VALUES (?,?,?, 'invalid', 'mailbox does not exist')", [a.workspaceId, a.projectId, 'bounced@partner.example']);
  const { deliver } = await import('../src/crm/email-out.js');
  const out = await deliver(a.workspaceId, Number(m.id), { projectId: a.projectId, actorId: a.userId });
  assert.equal(out.sent, false);
  assert.match(String(out.reason || ''), /Cc or Bcc/);
});

test('attachment URLs on the workflow text: stored with the flag, refused when not https', async () => {
  const a = await tenant('w43-mms@example.com');
  const c = await a.contact('Gus Hale', 'gus.hale@example.com', { phone: '+15025550101' });
  const cfg = { body: 'Your receipt', media: 'https://files.example.com/receipt.png' };
  const off = await a.go(a.run({ contact_id: c.id }), 'draft_sms', cfg);
  assert.equal(off.outcome, 'blocked');
  assert.equal((await one("SELECT media_urls FROM crm_messages WHERE workspace_id=? AND channel='sms' ORDER BY id DESC LIMIT 1", [a.workspaceId])).media_urls, null, 'no media without the flag');
  withFlags('workflowSmsMedia');
  const on = await a.go(a.run({ contact_id: c.id }), 'draft_sms', cfg);
  assert.equal(on.outcome, 'blocked');
  const row = await one("SELECT media_urls FROM crm_messages WHERE workspace_id=? AND channel='sms' ORDER BY id DESC LIMIT 1", [a.workspaceId]);
  assert.deepEqual(JSON.parse(row.media_urls), ['https://files.example.com/receipt.png']);
  const bad = await a.go(a.run({ contact_id: c.id }), 'draft_sms', { body: 'x', media: 'http://files.example.com/a.png' });
  assert.equal(bad.outcome, 'skipped');
});

test('the products merge field reads the products on a triggering order', async () => {
  const a = await tenant('w43-prod@example.com');
  const c = await a.contact('Hal Quinn', 'hal.quinn@example.com', { phone: '+15025550102' });
  await a.go(a.run({ contact_id: c.id, context: JSON.stringify({ products: 'Shirt x2\nCap x1' }) }), 'draft_sms', { body: 'Thanks for your order:\n{{trigger.products}}' });
  const row = await one("SELECT body FROM crm_messages WHERE workspace_id=? AND channel='sms' ORDER BY id DESC LIMIT 1", [a.workspaceId]);
  assert.match(row.body, /Shirt x2\nCap x1/);
});

function fakeRequest() {
  const calls = [];
  const fn = (opts, cb) => {
    calls.push(opts);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = (body) => {
      calls[calls.length - 1].sentBody = body;
      setImmediate(() => { const res = new EventEmitter(); res.statusCode = 200; res.headers = {}; res.resume = () => {}; res.destroy = () => {}; cb(res); res.emit('close'); });
    };
    return req;
  };
  fn.calls = calls;
  return fn;
}
const PUBLIC = '93.184.216.34';
const hookDef = (step) => ({ trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'webhook_custom_webhook', config: step }, { id: 's2', type: 'add_note', config: { body: 'hi' } }] });
const HOOK = { url: 'https://hooks.example.com/in', method: 'POST', headers: 'X-Key: key-test-value', query: 'src=rankhub', body: '{"n":"{{contact.first_name}}"}' };

test('custom webhook: the job holds ids only, rebuilds the request from the published definition, and sends it once', async () => {
  const a = await tenant('w43-hook@example.com');
  const c = await a.contact('Ivy Nash', 'ivy.nash@example.com');
  const wid = await a.workflow('Hooks');
  const vid = (await q('INSERT INTO crm_workflow_versions (workspace_id, project_id, workflow_id, version, definition) VALUES (?,?,?,1,?)', [a.workspaceId, a.projectId, wid, JSON.stringify(hookDef(HOOK))])).insertId;
  const rid = (await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, status, context) VALUES (?,?,?,?,?,?,'manual','active','{}')", [a.workspaceId, a.projectId, wid, vid, c.id, `t:${wid}:${c.id}:hook`])).insertId;
  const run = a.run({ id: rid, contact_id: c.id, seq: 3, workflow_id: wid, project_id: a.projectId });
  const off = await a.go(run, 'webhook_custom_webhook', HOOK);
  assert.equal(off.outcome, 'skipped');
  assert.equal(await count("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_custom_webhook_send'"), 0);
  withFlags('customWebhook');
  const on = await a.go(run, 'webhook_custom_webhook', HOOK);
  assert.equal(on.outcome, 'ok');
  const jobs = await q("SELECT payload FROM jobs WHERE type='crm_custom_webhook_send'");
  assert.equal(jobs.length, 1, 'one request queued after the commit');
  const raw = typeof jobs[0].payload === 'string' ? jobs[0].payload : JSON.stringify(jobs[0].payload);
  assert.equal(raw.includes('key-test-value'), false, 'the header value is not copied into the job row');
  assert.equal(raw.includes('hooks.example.com'), false, 'nor the owner URL');
  const payload = JSON.parse(raw);
  assert.equal(payload.runId, rid);
  assert.equal(payload.stepId, 's1');
  // the job runs: it reads the definition from the database and sends with the owner's headers and the merged body
  const request = fakeRequest();
  const out = await wf.runCustomWebhookJob({ workspace_id: a.workspaceId, payload }, { lookup: async () => [{ address: PUBLIC, family: 4 }], request });
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  assert.equal(request.calls.length, 1);
  assert.equal(request.calls[0].method, 'POST');
  assert.equal(request.calls[0].path, '/in?src=rankhub');
  assert.equal(request.calls[0].headers['X-Key'], 'key-test-value');
  assert.equal(request.calls[0].sentBody, '{"n":"Ivy"}');
  // another workspace cannot make the job read this run
  const b = await tenant('w43-hook-b@example.com');
  const other = await wf.runCustomWebhookJob({ workspace_id: b.workspaceId, payload }, { lookup: async () => [{ address: PUBLIC, family: 4 }], request: fakeRequest() });
  assert.equal(other.result.ok, false);
});

test('an owner or admin may save its own URL; a member cannot create, import or apply one; an export copy has no header values', async () => {
  const a = await tenant('w43-gate@example.com');
  const member = { ...a.scope, role: 'member', customUrl: false };
  const def = hookDef(HOOK);
  await assert.rejects(() => wf.createWorkflow(member, { name: 'Member hook', folder: 'Team', definition: def }), (e) => /owner or admin/.test(e.message));
  const made = await wf.createWorkflow(a.scope, { name: 'Owner hook', folder: 'Team', definition: def });
  assert.ok(made.id);
  const snap = await admin.createSnapshot(a.scope, { name: 'Hooks', workflow_ids: [made.id] });
  const owner = await admin.exportSnapshot(a.scope, { snapshot_id: snap.id });
  assert.match(owner.json, /key-test-value/, 'the owner keeps the values');
  const copy = await admin.exportSnapshot(member, { snapshot_id: snap.id });
  assert.equal(copy.json.includes('key-test-value'), false, 'a member gets no header value');
  assert.match(copy.json, /headers_pending/);
  await assert.rejects(() => admin.applySnapshot(member, { snapshot_id: snap.id }), (e) => /Only an owner or admin/.test(e.message), 'refused by the owner-only check');
  await assert.rejects(() => admin.importSnapshot(member, { name: 'Imported', json: owner.json }), (e) => /owner or admin/.test(e.message));
  const ownerImport = await admin.importSnapshot(a.scope, { name: 'Imported', json: owner.json });
  assert.equal(ownerImport.workflows, 1);
  // a member's snapshot copy (values removed) cannot be published until an owner types the headers again
  const fromCopy = await admin.importSnapshot(a.scope, { name: 'From copy', json: copy.json });
  const kept = await admin.exportSnapshot(a.scope, { snapshot_id: fromCopy.id });
  assert.equal(kept.json.includes('key-test-value'), false, 'the imported copy holds no header value');
  assert.match(kept.json, /headers_pending/);
});

test('a member editing another step keeps the real header values and is not refused', async () => {
  const a = await tenant('w43-edit@example.com');
  const wid = (await wf.createWorkflow(a.scope, { name: 'Edit me', folder: 'Team', definition: hookDef(HOOK) })).id;
  const member = { ...a.scope, role: 'member', customUrl: false };
  await wf.editDraft(member, { workflow_id: wid }, (d) => { d.steps[1].config.body = 'changed by a member'; return d; });
  const row = await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid]);
  const d = JSON.parse(row.draft_definition);
  assert.equal(d.steps[0].config.headers, 'X-Key: key-test-value', 'the real value stays');
  assert.equal(d.steps[1].config.body, 'changed by a member');
});

test('Cc suppression: a Cc address opted out in this workspace stops a workflow email, with the flag on; other sends are unchanged', async () => {
  const a = await tenant('w43-supp@example.com');
  const c = await a.contact('Jan Oyelaran', 'jan.oyelaran@example.com');
  const other = await a.contact('Kim Osei', 'kim.osei@example.com');
  withFlags('workflowEmailOptions');
  await a.go(a.run({ contact_id: c.id }), 'draft_email', { subject: 'S', body: 'B', cc: 'quiet@partner.example' });
  const m = await one("SELECT id FROM crm_messages WHERE workspace_id=? AND source_type='workflow' ORDER BY id DESC LIMIT 1", [a.workspaceId]);
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'granted',0,'test')", [c.id, a.workspaceId, a.projectId, 'jan.oyelaran@example.com']);
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'revoked',1,'test')", [other.id, a.workspaceId, a.projectId, 'quiet@partner.example']);
  const { deliver } = await import('../src/crm/email-out.js');
  const out = await deliver(a.workspaceId, Number(m.id), { projectId: a.projectId, actorId: a.userId });
  assert.equal(out.sent, false);
  assert.match(String(out.reason || ''), /opted out or unsubscribed/);
  // an inbox message with the same Cc is not held by this check (its send is unchanged from main)
  await q("UPDATE crm_messages SET source_type='inbox' WHERE id=?", [m.id]);
  const plain = await deliver(a.workspaceId, Number(m.id), { projectId: a.projectId, actorId: a.userId });
  assert.doesNotMatch(String(plain.reason || ''), /Cc or Bcc/);
});

const PUB_DEF = (step) => ({ trigger: { type: 'manual', filters: {} }, steps: [{ id: 's1', type: 'webhook_custom_webhook', config: step }] });

test('publish: a member or an API key cannot publish a new own-URL webhook step; an owner can; a member may republish an unchanged one', async () => {
  const a = await tenant('w43-pub@example.com');
  const wid = (await wf.createWorkflow(a.scope, { name: 'Pub me', folder: 'Team', definition: PUB_DEF(HOOK) })).id;
  const member = { ...a.scope, role: 'member', customUrl: false };
  // an API key session gets customUrl false (tools/crm-workflows.js scopeOf); the same refusal applies
  const apiKey = { ...a.scope, role: 'owner', customUrl: false };
  await assert.rejects(() => wf.publish(member, { workflow_id: wid }), (e) => /Only an owner or admin can publish/.test(e.message));
  await assert.rejects(() => wf.publish(apiKey, { workflow_id: wid }), (e) => /Only an owner or admin can publish/.test(e.message));
  await wf.publish(a.scope, { workflow_id: wid });
  await wf.saveDraft(a.scope, { workflow_id: wid, definition: PUB_DEF(HOOK) });
  await wf.publish(member, { workflow_id: wid });
  await wf.saveDraft(a.scope, { workflow_id: wid, definition: PUB_DEF({ ...HOOK, url: 'https://hooks.example.com/other' }) });
  await assert.rejects(() => wf.publish(member, { workflow_id: wid }), (e) => /Only an owner or admin can publish/.test(e.message));
  await wf.publish(a.scope, { workflow_id: wid });
});

test('the job sends nothing once the run is cancelled, or once its contact is gone', async () => {
  withFlags('customWebhook');
  const a = await tenant('w43-live@example.com');
  const c = await a.contact('Lee Moss', 'lee.moss@example.com');
  const wid = await a.workflow('Live');
  const vid = (await q('INSERT INTO crm_workflow_versions (workspace_id, project_id, workflow_id, version, definition) VALUES (?,?,?,1,?)', [a.workspaceId, a.projectId, wid, JSON.stringify(hookDef(HOOK))])).insertId;
  const mk = async () => (await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, status, context) VALUES (?,?,?,?,?,?,'manual','active','{}')", [a.workspaceId, a.projectId, wid, vid, c.id, `t:${wid}:${Math.random()}`])).insertId;
  const rid = await mk();
  await q("UPDATE crm_workflow_runs SET status='cancelled' WHERE id=?", [rid]);
  const req1 = fakeRequest();
  const r1 = await wf.runCustomWebhookJob({ workspace_id: a.workspaceId, payload: { runId: rid, stepId: 's1', projectId: a.projectId } }, { lookup: async () => [{ address: PUBLIC, family: 4 }], request: req1 });
  assert.equal(req1.calls.length, 0, 'nothing sent');
  assert.equal(r1.result.skipped, true);
  assert.match(r1.result.error, /cancelled/);
  const rid2 = await mk();
  await q('UPDATE crm_contacts SET deleted_at=NOW() WHERE id=?', [c.id]);
  const req2 = fakeRequest();
  const r2 = await wf.runCustomWebhookJob({ workspace_id: a.workspaceId, payload: { runId: rid2, stepId: 's1', projectId: a.projectId } }, { lookup: async () => [{ address: PUBLIC, family: 4 }], request: req2 });
  assert.equal(req2.calls.length, 0, 'nothing sent to a removed contact');
  assert.equal(r2.result.skipped, true);
  assert.match(r2.result.error, /no longer exists/);
});

test('the job refuses a run whose version belongs to another project', async () => {
  withFlags('customWebhook');
  const a = await tenant('w43-verproj@example.com');
  const c = await a.contact('Mo Park', 'mo.park@example.com');
  const other = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Elsewhere', 'elsewhere.example']);
  const wid = await a.workflow('Ver');
  const vid = (await q('INSERT INTO crm_workflow_versions (workspace_id, project_id, workflow_id, version, definition) VALUES (?,?,?,1,?)', [a.workspaceId, other.insertId, wid, JSON.stringify(hookDef(HOOK))])).insertId;
  const rid = (await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, status, context) VALUES (?,?,?,?,?,?,'manual','active','{}')", [a.workspaceId, a.projectId, wid, vid, c.id, `t:${wid}:ver`])).insertId;
  const req = fakeRequest();
  const r = await wf.runCustomWebhookJob({ workspace_id: a.workspaceId, payload: { runId: rid, stepId: 's1', projectId: a.projectId } }, { lookup: async () => [{ address: PUBLIC, family: 4 }], request: req });
  assert.equal(req.calls.length, 0);
  assert.equal(r.result.ok, false);
  assert.match(r.result.error, /no longer in this workflow/);
});

test('find and replace: a member finds no header or query token and a replace leaves them unchanged; the owner still finds them', async () => {
  const a = await tenant('w43-find@example.com');
  const def = { trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'webhook_custom_webhook', config: { ...HOOK, query: 'token=qtok-9911' } }] };
  const wid = (await wf.createWorkflow(a.scope, { name: 'Find me', folder: 'Team', definition: def })).id;
  const member = { ...a.scope, role: 'member', customUrl: false };
  const hit = await admin.findReplaceWorkflow(member, { workflow_id: wid, find: 'key-test-value', replace: 'replaced', dry: true });
  assert.equal(hit.total, 0, 'the header value is not searched');
  const qhit = await admin.findReplaceWorkflow(member, { workflow_id: wid, find: 'qtok-9911', replace: 'replaced', dry: true });
  assert.equal(qhit.total, 0, 'the query value is not searched');
  const rep = await admin.findReplaceWorkflow(member, { workflow_id: wid, find: 'key-test-value', replace: 'replaced' });
  assert.equal(rep.total, 0);
  const row = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);
  assert.equal(row.steps[0].config.headers, 'X-Key: key-test-value', 'the header is unchanged');
  assert.equal(row.steps[0].config.query, 'token=qtok-9911', 'the query is unchanged');
  const ownerHit = await admin.findReplaceWorkflow(a.scope, { workflow_id: wid, find: 'key-test-value', replace: 'x', dry: true });
  assert.ok(ownerHit.total >= 1, 'the owner can search it');
});

test('a member read masks the query values too, and a member save keeps the stored headers and query of a step with no URL', async () => {
  const a = await tenant('w43-mask@example.com');
  const member = { ...a.scope, role: 'member', customUrl: false };
  const def = { trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'webhook_custom_webhook', config: { headers: 'X-Old: keep-me', query: 'key=keep-q' } }] };
  const wid = (await wf.createWorkflow(a.scope, { name: 'No url', folder: 'Team', definition: def })).id;
  const view = await wf.readWorkflow(member, wid);
  assert.match(view.draft.steps[0].config.query, /^key=••••$/);
  assert.equal(String(view.draft_definition).includes('keep-q'), false);
  await wf.saveDraft(member, { workflow_id: wid, definition: view.draft });
  const row = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);
  assert.equal(row.steps[0].config.headers, 'X-Old: keep-me');
  assert.equal(row.steps[0].config.query, 'key=keep-q');
});

test('a workflow email with Cc is blocked when CRM_WORKFLOW_EMAIL_OPTIONS is off; an inbox email with Cc is not held by this check', async () => {
  const a = await tenant('w43-ccoff@example.com');
  const c = await a.contact('Nia Ford', 'nia.ford@example.com');
  withFlags('workflowEmailOptions');
  await a.go(a.run({ contact_id: c.id }), 'draft_email', { subject: 'S', body: 'B', cc: 'copy@partner.example' });
  const m = await one("SELECT id FROM crm_messages WHERE workspace_id=? AND source_type='workflow' ORDER BY id DESC LIMIT 1", [a.workspaceId]);
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'granted',0,'test')", [c.id, a.workspaceId, a.projectId, 'nia.ford@example.com']);
  const { deliver } = await import('../src/crm/email-out.js');
  config.crm.workflowEmailOptions = false;
  const off = await deliver(a.workspaceId, Number(m.id), { projectId: a.projectId, actorId: a.userId });
  assert.equal(off.sent, false);
  assert.match(String(off.reason || ''), /Cc and Bcc are off/);
  await q("UPDATE crm_messages SET source_type='inbox', status='blocked' WHERE id=?", [m.id]);
  const inbox = await deliver(a.workspaceId, Number(m.id), { projectId: a.projectId, actorId: a.userId });
  assert.doesNotMatch(String(inbox.reason || ''), /Cc|Bcc/);
});

const TOKENS = ['key-test-value', 'qtok-9911', 'body-tok-77', 'hooks.example.com/in'];
const aiSetup = async (email) => {
  const a = await tenant(email);
  await q("INSERT INTO crm_workflow_settings (workspace_id, project_id, ai_helper) VALUES (?,?,1) ON DUPLICATE KEY UPDATE ai_helper=1", [a.workspaceId, a.projectId]);
  const def = { trigger: { type: 'manual', filters: {} }, steps: [{ id: 's1', type: 'webhook_custom_webhook', config: { ...HOOK, query: 'token=qtok-9911', body: '{"secret":"body-tok-77"}' } }] };
  const wid = (await wf.createWorkflow(a.scope, { name: 'AI me', folder: 'Team', definition: def })).id;
  return { a, wid };
};

test('AI assist with an owner session: the prompt handed to the model holds no header, query, URL or body value', async () => {
  const { a, wid } = await aiSetup('w43-ai-assist@example.com');
  const aiMod = await import('../src/crm/workflow-ai.js');
  const calls = [];
  aiMod.setComplete(async (args) => { calls.push(args); return { text: 'ok' }; }, () => true);
  try { await aiMod.assist(a.scope, { workflow_id: wid, message: 'what does this step do?' }); } finally { aiMod.setComplete(null); }
  assert.equal(calls.length, 1, 'the model was called');
  const sent = JSON.stringify(calls);
  for (const t of TOKENS) assert.equal(sent.includes(t), false, `no ${t} in the prompt`);
  assert.match(sent, /hooks\.example\.com/, 'only the host is shown');
});

test('AI build with an owner session: the model sees no own-request value, the undo row holds none in readable text, and the stored headers survive', async () => {
  const { a, wid } = await aiSetup('w43-ai-build@example.com');
  const aiMod = await import('../src/crm/workflow-ai.js');
  const calls = [];
  // the model returns the step without its request (it never had the values)
  aiMod.setComplete(async (args) => { calls.push(args); return { text: JSON.stringify({ trigger: { type: 'manual', filters: {} }, steps: [{ id: 's1', type: 'webhook_custom_webhook', config: { body: '{"x":1}' } }, { id: 's2', type: 'add_note', config: { body: 'hi' } }] }) }; }, () => true);
  try { await aiMod.build(a.scope, { workflow_id: wid, prompt: 'Send the hook and add a note' }); } finally { aiMod.setComplete(null); }
  for (const t of TOKENS) assert.equal(JSON.stringify(calls).includes(t), false, `no ${t} sent to the model`);
  const undoRows = await q("SELECT body FROM crm_workflow_ai_chats WHERE workspace_id=? AND workflow_id=? AND role='undo'", [a.workspaceId, wid]);
  assert.equal(undoRows.length, 1);
  for (const t of TOKENS) assert.equal(String(undoRows[0].body).includes(t), false, `no ${t} in the chat row`);
  const chats = await q("SELECT body FROM crm_workflow_ai_chats WHERE workspace_id=? AND workflow_id=?", [a.workspaceId, wid]);
  for (const r of chats) for (const t of TOKENS) assert.equal(String(r.body).includes(t), false, `no ${t} in any chat row`);
  const row = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);
  const s1 = row.steps.find((s) => s.id === 's1');
  assert.equal(s1.config.headers, HOOK.headers, 'stored headers unchanged');
  assert.equal(s1.config.url, HOOK.url, 'stored URL unchanged');
  assert.equal(s1.config.body, '{"secret":"body-tok-77"}', 'stored body unchanged');
});

test('AI undo puts back a step the build removed, with its real headers', async () => {
  const { a, wid } = await aiSetup('w43-ai-undo@example.com');
  const aiMod = await import('../src/crm/workflow-ai.js');
  aiMod.setComplete(async () => ({ text: JSON.stringify({ trigger: { type: 'manual', filters: {} }, steps: [{ id: 's2', type: 'add_note', config: { body: 'only a note' } }] }) }), () => true);
  try { await aiMod.build(a.scope, { workflow_id: wid, prompt: 'Replace it with a plain note' }); } finally { aiMod.setComplete(null); }
  let row = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);
  assert.equal(row.steps.some((s) => s.id === 's1'), false, 'the build removed the step');
  await aiMod.undoBuild(a.scope, { workflow_id: wid });
  row = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);
  const s1 = row.steps.find((s) => s.id === 's1');
  assert.ok(s1, 'the step is back');
  assert.equal(s1.config.headers, HOOK.headers);
  assert.equal(s1.config.body, '{"secret":"body-tok-77"}');
});

test('AI explain with an owner session: the prompt holds no own-request value', async () => {
  const { a, wid } = await aiSetup('w43-ai-explain@example.com');
  const bai = await import('../src/ai/workflow-builder-ai.js');
  const calls = [];
  bai.setRunLlm(async (scope, args) => { calls.push(args); return { text: 'ok' }; });
  try { await bai.explainWorkflow(a.scope, { workflow_id: wid, question: 'explain' }); } finally { bai.setRunLlm(null); }
  assert.equal(calls.length, 1);
  const sent = JSON.stringify(calls);
  for (const t of TOKENS) assert.equal(sent.includes(t), false, `no ${t} in the explain prompt`);
});

test('a member reads the hook URL as its host only and the body hidden; a member save keeps the stored URL and body', async () => {
  const a = await tenant('w43-urlmask@example.com');
  const wid = (await wf.createWorkflow(a.scope, { name: 'Url mask', folder: 'Team', definition: hookDef(HOOK) })).id;
  const member = { ...a.scope, role: 'member', customUrl: false };
  const view = await wf.readWorkflow(member, wid);
  assert.equal(view.draft.steps[0].config.url, 'https://hooks.example.com/••••');
  assert.equal(view.draft.steps[0].config.body, '••••');
  assert.equal(String(view.draft_definition).includes('hooks.example.com/in'), false);
  await wf.saveDraft(member, { workflow_id: wid, definition: view.draft });
  const row = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);
  assert.equal(row.steps[0].config.url, HOOK.url, 'stored URL kept');
  assert.equal(row.steps[0].config.body, HOOK.body, 'stored body kept');
});

test('a snapshot a member creates holds no hook URL, and the owner export shows none either', async () => {
  const a = await tenant('w43-urlsnap@example.com');
  const wid = (await wf.createWorkflow(a.scope, { name: 'Snap url', folder: 'Team', definition: hookDef(HOOK) })).id;
  const member = { ...a.scope, role: 'member', customUrl: false };
  const snap = await admin.createSnapshot(member, { name: 'Member snap', workflow_ids: [wid] });
  const out = await admin.exportSnapshot(a.scope, { snapshot_id: snap.id });
  assert.equal(out.json.includes('hooks.example.com'), false, 'no hook URL in the stored snapshot');
  assert.equal(out.json.includes('key-test-value'), false);
});
