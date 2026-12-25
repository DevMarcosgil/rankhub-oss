import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { q, one, closePool, getPool } = await import('../src/db.js');
const { ensureQuoteFollowupJobs, runScheduledQuoteFollowups } = await import('../src/crm/followups.js');
const { attachQuoteFollowupStatuses, getQuoteFollowupPolicy, listQuoteFollowupsForProposal, recordQuoteFollowupStep, runQuoteFollowupSweep } = await import('../src/field/quote-followup-policy.js');
let app;
before(async () => { assert.ok(ok, 'MariaDB is required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

async function tenant(label) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: label + '@example.com', password: 'test-password-123', workspaceName: label });
  const { insertId: projectId } = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, label, label + '.example']);
  const session = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { scope: { workspaceId, projectId, userId }, browser: createBrowser(app, { cookie: 'rh_session=' + session }) };
}

async function enable(t) {
  const r = await t.browser.post('/field/proposals/followup-policy?format=json&project=' + t.scope.projectId, {
    enabled: true, cadence_days: '2, 5', max_reminders: 2,
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().policy.cadence_days, [2, 5]);
}

const now = new Date('2026-12-04T12:00:00Z');
const sent = new Date('2026-12-01T12:00:00Z');
async function quote(t, contactId, status = 'sent') {
  const { workspaceId, projectId } = t.scope;
  const doc = await q("INSERT INTO crm_documents (workspace_id,project_id,kind,contact_id,public_token) VALUES (?,?,'proposal',?,REPLACE(UUID(),'-',''))",
    [workspaceId, projectId, contactId]);
  const p = await q('INSERT INTO field_proposals (workspace_id,project_id,document_id,job_id,options,status,sent_at) VALUES (?,?,?,1,?, ?,?)',
    [workspaceId, projectId, doc.insertId, '[]', status, sent]);
  return p.insertId;
}
async function message(t, contactId, at, direction = 'inbound') {
  const { workspaceId, projectId } = t.scope;
  await q("INSERT IGNORE INTO crm_conversations (workspace_id,project_id,contact_id,channel) VALUES (?,?,?,'email')", [workspaceId, projectId, contactId]);
  const c = await one("SELECT id FROM crm_conversations WHERE workspace_id=? AND project_id=? AND contact_id=? AND channel='email'", [workspaceId, projectId, contactId]);
  await q("INSERT INTO crm_messages (workspace_id,project_id,conversation_id,channel,direction,status,body,created_at) VALUES (?,?,?,'email',?,'received','fixture',?)",
    [workspaceId, projectId, c.id, direction, at]);
}
const sweep = (t, at = now) => runScheduledQuoteFollowups({ workspace_id: t.scope.workspaceId, payload: { projectId: t.scope.projectId } }, at);

test('scheduler queues each due step once during concurrent sweeps and only for its workspace and project', async () => {
  const a = await tenant('a'), b = await tenant('b');
  await enable(a);
  const id = await quote(a, 101), other = await quote(b, 101);
  const sibling = await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Sibling','sibling.example')", [a.scope.workspaceId]);
  const siblingJob = { scope: { ...a.scope, projectId: sibling.insertId } };
  const siblingId = await quote(siblingJob, 101);
  const cross = await a.browser.post('/field/proposals/followup-policy?format=json&project=' + b.scope.projectId, { enabled: true });
  assert.equal(cross.statusCode, 404);
  assert.equal((await getQuoteFollowupPolicy(b.scope)).enabled, false);
  assert.equal((await recordQuoteFollowupStep(a.scope, { proposalId: other, stepNumber: 1 })).inserted, false);
  await message(b, 101, now); await message(siblingJob, 101, now);
  await message(a, 101, new Date(sent.getTime() - 1000)); await message(a, 101, now, 'outbound');
  await Promise.all([ensureQuoteFollowupJobs(), ensureQuoteFollowupJobs()]);
  const jobs = await q("SELECT * FROM jobs WHERE type='field_quote_followups'");
  assert.equal(jobs.length, 1); assert.equal(jobs[0].workspace_id, a.scope.workspaceId);
  await Promise.all([sweep(a), sweep(a)]);
  await sweep(a);
  const logs = () => listQuoteFollowupsForProposal(a.scope, id);
  assert.deepEqual((await logs()).map(l => [l.step_number,l.status]), [[1,'queued']]);
  assert.deepEqual(await listQuoteFollowupsForProposal(b.scope, other), []);
  assert.deepEqual(await listQuoteFollowupsForProposal(siblingJob.scope, siblingId), []);
  const nextWeek = new Date('2026-12-08T12:00:00Z');
  await sweep(a, nextWeek); await sweep(a, nextWeek);
  assert.deepEqual((await logs()).map(l => l.step_number), [1, 2]);
  const cards = [{ id, status: 'sent' }]; await attachQuoteFollowupStatuses(a.scope, cards);
  assert.equal(cards[0].followup.label, 'Done (2/2)');
  assert.equal((await one('SELECT COUNT(*) n FROM crm_messages')).n, 4);
});

test('customer replies, closed quotes, manual outcomes and past expiries suppress future reminders', async () => {
  const a = await tenant('suppress');
  await enable(a);
  const replied = await quote(a, 201, 'viewed');
  const closed = await quote(a, 202, 'signed');
  const expired = await quote(a, 203);
  const lost = await quote(a, 204);
  await q('UPDATE field_proposals SET expires_at=? WHERE id=?', [new Date(now.getTime() - 1000), expired]);
  await q("UPDATE field_proposals SET outcome='lost' WHERE id=?", [lost]);
  await message(a, 201, now);
  await Promise.all([sweep(a), sweep(a)]);
  for (const [id, reason] of [[replied,'customer_replied'],[closed,'quote_signed'],[expired,'quote_expired'],[lost,'quote_lost']]) {
    const logs = await listQuoteFollowupsForProposal(a.scope, id);
    assert.deepEqual(logs.map(l => [l.step_number,l.status,l.suppression_reason]), [[0,'suppressed',reason]]);
  }
  assert.equal((await one('SELECT COUNT(*) n FROM crm_messages')).n, 1);
});

test('submitting the policy form clears unchecked boxes and disabling it stops its scheduled job', async () => {
  const a = await tenant('settings');
  await enable(a);
  const response = await a.browser.post('/field/proposals/followup-policy?project=' + a.scope.projectId,
    'cadence_days=3&max_reminders=2&stop_on_closed=1', { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(response.statusCode, 303, response.body);
  assert.equal(response.headers.location, '/field/proposals?project=' + a.scope.projectId + '&saved=policy');
  const policy = await getQuoteFollowupPolicy(a.scope);
  assert.equal(policy.enabled, false); assert.equal(policy.stop_on_reply, false); assert.equal(policy.stop_on_closed, true);
  assert.equal((await sweep(a)).done, true);
});

test('a change committed after candidate selection wins over the stale due reminder', async () => {
  const a = await tenant('concurrent-change');
  await enable(a);
  const id = await quote(a, 305);
  const args = [a.scope.workspaceId, a.scope.projectId, id];
  const selected = await q('SELECT id, status, sent_at FROM field_proposals WHERE workspace_id=? AND project_id=? AND id=?', args);
  const conn = await getPool().getConnection();
  let pending;
  try {
    await conn.beginTransaction();
    // The portal submits under this lock; this connection represents its in-flight change.
    await conn.query('SELECT id FROM field_proposals WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE', args);
    await conn.query("INSERT INTO field_quote_change_requests (workspace_id,project_id,proposal_id,message) VALUES (?,?,?,'Change the underlayment')", args);
    pending = runQuoteFollowupSweep(a.scope, { quotes: selected, now });
    await conn.commit();
  } finally {
    await conn.rollback();
    conn.release();
  }
  const result = await pending;
  assert.equal(result.queued, 0); assert.equal(result.suppressed, 1);
  assert.deepEqual((await listQuoteFollowupsForProposal(a.scope, id)).map(r => [r.step_number, r.suppression_reason]), [[0, 'change_requested']]);
  await q("UPDATE field_quote_change_requests SET status='resolved' WHERE workspace_id=? AND project_id=? AND proposal_id=?", args);
  await sweep(a);
  assert.equal((await listQuoteFollowupsForProposal(a.scope, id)).length, 1);
});
