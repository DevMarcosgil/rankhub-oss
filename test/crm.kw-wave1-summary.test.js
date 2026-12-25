// test/crm.kw-wave1-summary.test.js — KW Wave 1 F3: per-contact AI summary.
// Generated on the job queue through the workspace AI door, from that
// contact's records only. No test calls a real model: aiDeps.complete is
// replaced (the documented seam) and every prompt it receives is captured,
// so the test can prove the material contains this contact's records and
// not another contact's. Needs MariaDB: TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const llm = await import('../src/ai/llm.js');
const summary = await import('../src/crm/contact-summary.js');

const prompts = [];
const realComplete = llm.aiDeps.complete;
const realConfigured = llm.aiDeps.configured;
llm.aiDeps.configured = () => true;
llm.aiDeps.complete = async ({ system, user }) => {
  prompts.push({ system, user });
  return { text: 'A short briefing written from the records.', usage: { input: 120, output: 42 }, model: 'test-model-1' };
};

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { llm.aiDeps.complete = realComplete; llm.aiDeps.configured = realConfigured; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); prompts.length = 0; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS kw1 summary', { ai = true } = {}) {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `kw1s${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `kw1s-${seq}.example`]);
  const projectId = Number(p.insertId);
  if (ai) await q("INSERT INTO crm_ai_settings (workspace_id, enabled, plan, provider) VALUES (?,1,'pay_per_use','anthropic')", [workspaceId]);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const t = { b, userId, workspaceId, projectId, scope };
  t.url = (path = 'contacts', extra = '') => `/crm/${path}?format=json&project=${projectId}${extra}`;
  t.act = (path, body, extra) => b.post(t.url(path, extra), body);
  t.must = async (path, body, extra) => { const r = await t.act(path, body, extra); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; };
  return t;
}
const note = (t, contactId, body) => crm.addNote(t.scope, { contact_id: contactId, body });

test('migration 934: the summaries table exists and a new contact has no summary', async () => {
  const tables = await q("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='crm_contact_summaries'");
  assert.equal(Number(tables[0].n), 1);
  const t = await workspace(); const c = await crm.createContactTx(t.scope, { name: 'New Nancy' });
  assert.equal(await t.must('contacts', { action: 'summary', contact_id: c.id }), null);
});

test('summarize queues a job; the job writes the summary from this contact\u2019s records only', async () => {
  const t = await workspace();
  const a = await crm.createContactTx(t.scope, { name: 'Briefed Brenda' });
  const b = await crm.createContactTx(t.scope, { name: 'Other Oscar' });
  await note(t, a.id, 'Brenda asked for the cedar shake quote on Tuesday.');
  await note(t, b.id, 'Oscar mentioned his bowling league championship.');
  const r = await t.must('contacts', { action: 'summarize', contact_id: a.id });
  assert.equal(r.queued, true);
  assert.equal(await summary.latestSummary(t.scope, a.id), null); // nothing until the job runs
  await tick();
  const s = await t.must('contacts', { action: 'summary', contact_id: a.id });
  assert.equal(s.body, 'A short briefing written from the records.');
  assert.equal(s.model, 'test-model-1');
  assert.equal(s.source_counts.notes, 1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].user, /cedar shake quote/); // her record went in
  assert.doesNotMatch(prompts[0].user, /bowling league/); // his did not
  assert.equal(await summary.latestSummary(t.scope, b.id), null); // and Oscar got no summary
});

test('regenerating keeps the history and the source counts move with the records', async () => {
  const t = await workspace();
  const a = await crm.createContactTx(t.scope, { name: 'History Henry' });
  await note(t, a.id, 'First note.');
  await t.must('contacts', { action: 'summarize', contact_id: a.id }); await tick();
  await note(t, a.id, 'Second note, added later.');
  await t.must('contacts', { action: 'summarize', contact_id: a.id }); await tick();
  const rows = await q('SELECT * FROM crm_contact_summaries WHERE workspace_id=? AND contact_id=? ORDER BY id', [t.workspaceId, a.id]);
  assert.equal(rows.length, 2);
  const latest = await summary.latestSummary(t.scope, a.id);
  assert.equal(latest.id, Number(rows[1].id));
  assert.equal(latest.source_counts.notes, 2);
});

test('with the workspace AI off, the job fails honestly and no summary is saved', async () => {
  const t = await workspace('WS kw1 summary off', { ai: false });
  const a = await crm.createContactTx(t.scope, { name: 'Dark Dana' });
  await note(t, a.id, 'A note nobody will summarize.');
  await t.must('contacts', { action: 'summarize', contact_id: a.id });
  await tick();
  assert.equal(await summary.latestSummary(t.scope, a.id), null);
  const job = await one("SELECT state, last_error FROM jobs WHERE workspace_id=? AND type='crm_contact_summary' ORDER BY id DESC LIMIT 1", [t.workspaceId]);
  assert.ok(job); assert.notEqual(job.state, 'done');
  assert.match(String(job.last_error || ''), /AI Employee is off/);
});

test('summarize-stale files ONE Tier-2 approval for the batch, and the batch action refuses a bare request', async () => {
  const t = await workspace();
  const a = await crm.createContactTx(t.scope, { name: 'Stale Stella' });
  const b = await crm.createContactTx(t.scope, { name: 'Stale Steve' });
  await note(t, a.id, 'One.'); await note(t, b.id, 'Two.');
  const r = await t.must('contacts', { action: 'summarize-stale' });
  assert.equal(r.stale, 2);
  assert.ok(r.approval_id);
  const appr = await one('SELECT * FROM harness_approvals WHERE id=?', [r.approval_id]);
  assert.equal(appr.tool, 'crm/contacts');
  assert.equal(appr.action, 'summarize-batch');
  assert.equal(Number(appr.tier), 2);
  assert.equal(appr.status, 'pending');
  const bare = await t.act('contacts', { action: 'summarize-batch' });
  assert.equal(bare.statusCode, 403); // only an approved approval may run it
});

test('a summary never crosses a workspace line', async () => {
  const t = await workspace();
  const other = await workspace();
  const theirs = await crm.createContactTx(other.scope, { name: 'Foreign Fiona' });
  await note(other, theirs.id, 'Her private note.');
  await other.must('contacts', { action: 'summarize', contact_id: theirs.id }); await tick();
  assert.ok(await summary.latestSummary(other.scope, theirs.id));
  assert.equal(await t.must('contacts', { action: 'summary', contact_id: theirs.id }), null);
  await assert.rejects(() => summary.generateContactSummary(t.scope, theirs.id), /not found/i);
});
