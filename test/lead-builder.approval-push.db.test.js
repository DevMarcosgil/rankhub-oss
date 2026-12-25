// Lead Builder push-crm through the APPROVAL-EXECUTION path — defect 4
// (Dec 22, 2026). Approvals #406 (P1, campaign 1) and #407 (P2, campaign 2)
// were queued with params { campaign_id } — the id every other lead-builder
// action takes — and owner-approved, but execution failed identically:
// "Lead Builder failed: Unknown column 'NaN' in 'WHERE'". Root cause: the
// push-crm handler reads only run_id, so field('run_id') was undefined,
// Number(undefined) is NaN, and the driver inlines NaN as a literal into
// the SQL. Direct-call tests never covered this: they always passed
// run_id explicitly, and the FM3 queue-time validator had no entry for
// grow/lead-builder:push-crm, so the unexecutable payload reached the
// owner instead of being refused at queue time.
// This suite queues the exact production payload shape (campaign_id only)
// through the real policy gateway, decides it as the owner, and lets the
// real approval executor (src/api/tools.js) run it — plus the two guards:
// an id-less push-crm refuses at queue time, and a garbage run_id gets a
// clean handler error instead of NaN SQL.
// Run with its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3309/rankhub_test_lbpush \
//     node scripts/quiet.mjs -- node --test test/lead-builder.approval-push.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_RUNTIME = '1';
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-lbpush';
process.env.LEAD_BUILDER = '1';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey, parseKeyScopes } = await import('../src/api/keys.js');
await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');
const { getTool } = await import('../src/tools/registry.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `lbpush-${seq}@example.com`, password: 'longenough123', workspaceName: `LbPush Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `lbpush-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t) => {
  const scopes = ['read', 'run', 'write', 'toolkit:grow', 'toolkit:harness'];
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'lbpush test', scopes, maxSpendUsdMonth: 50 });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseKeyScopes(row.scopes), apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
const decide = (t, approval) => P.executeApproval(t.workspaceId, approval.id, { auth: ownerAuth(t), projectId: t.projectId, reviewHash: approval.review_hash });

// Seed a campaign with one completed run and two pushable records; a third
// record's phone already exists in the CRM and must be skipped at push.
async function seedCampaign(t) {
  const spec = JSON.stringify({ category: 'property management company', geo: { label: 'Lexington, KY', locationName: 'Lexington,Kentucky,United States' }, capMicro: 25_000_000 });
  const c = await q('INSERT INTO lead_campaigns (workspace_id, project_id, brief, spec, cap_micro, status) VALUES (?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, 'test campaign', spec, 25_000_000, 'run']);
  const campaignId = Number(c.insertId);
  const r = await q('INSERT INTO lead_runs (campaign_id, workspace_id, project_id, status, fetched, kept) VALUES (?,?,?,?,?,?)',
    [campaignId, t.workspaceId, t.projectId, 'done', 3, 3]);
  const runId = Number(r.insertId);
  const rec = async (name, phone, key) => (await q(`INSERT INTO lead_records (run_id, campaign_id, workspace_id, project_id, name, phone, segment_key, tags, people, dedupe_key, dedupe_status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [runId, campaignId, t.workspaceId, t.projectId, name, phone, 'no-website|high|none', '["no-website"]', '[]', key, 'new'])).insertId;
  const pushed = await rec('Acme Property Group', '+1 859-555-0101', 'phone:8595550101');
  await rec('Beta Management', '+1 859-555-0102', 'phone:8595550102');
  await rec('Dupe Realty', '+1 859-555-0103', 'phone:8595550103');
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone, source) VALUES (?,?,?,?,?)',
    [t.workspaceId, t.projectId, 'Dupe Realty LLC', '8595550103', 'manual']);
  return { campaignId, runId, pushedRecordId: pushed };
}

const queuePush = async (t, auth, params, session) => P.evaluateCall({
  workspaceId: t.workspaceId, projectId: t.projectId, tool: 'grow/lead-builder', action: 'push-crm', run: true,
  args: { project: t.projectId, session, run: true, confirm: true, action: 'push-crm', params }, auth,
});

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('push-crm queued with campaign_id only (the #406/#407 shape) executes on owner approval and pushes the run', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const { campaignId, pushedRecordId } = await seedCampaign(t);
  const out = await queuePush(t, auth, { campaign_id: campaignId }, 'lbpush-approve-1');
  assert.equal(out.decision, 'queue', `expected the call to queue, got ${out.decision} (${out.reason || ''})`);
  const done = await decide(t, out.approval);
  assert.equal(done.approval.status, 'executed', `approval must execute, got ${done.approval.status}: ${JSON.stringify(done.approval.result || {})}`);
  assert.doesNotMatch(JSON.stringify(done.approval.result || {}), /NaN/, 'no NaN anywhere in the execution result');
  const contact = await one("SELECT * FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND source = 'lead-builder' AND name = 'Acme Property Group'", [t.workspaceId, t.projectId]);
  assert.ok(contact, 'the push created the Call List contact');
  const stored = await one('SELECT crm_contact_id FROM lead_records WHERE id = ?', [pushedRecordId]);
  assert.equal(Number(stored.crm_contact_id), Number(contact.id), 'the record carries its CRM contact id');
  const pushed = await one("SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND source = 'lead-builder'", [t.workspaceId, t.projectId]);
  assert.equal(Number(pushed.n), 2, 'two genuinely-new records pushed; the CRM dupe was skipped, not duplicated');
});

test('push-crm with neither run_id nor campaign_id is refused at queue time — nothing reaches the owner', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  await seedCampaign(t);
  const out = await queuePush(t, auth, {}, 'lbpush-approve-2');
  assert.equal(out.decision, 'refuse', `an id-less push must refuse at queue time, got ${out.decision}`);
  assert.equal(out.code, 'payload_incomplete');
  const rows = await one('SELECT COUNT(*) AS n FROM harness_approvals WHERE workspace_id = ?', [t.workspaceId]);
  assert.equal(Number(rows.n), 0, 'no approval row was created');
});

test('push-crm with a garbage run_id returns a clean error — never NaN SQL', async () => {
  const t = await tenant();
  await seedCampaign(t);
  const handler = getTool('grow/lead-builder')?.handler;
  assert.ok(handler, 'grow/lead-builder handler not registered');
  const view = await handler({ workspace: { id: t.workspaceId }, project: { id: t.projectId }, user: { id: t.userId }, input: { run: true, action: 'push-crm', params: { run_id: 'abc' } }, req: { body: {}, query: {} } });
  assert.equal(view.state, 'error');
  assert.match(view.message, /run_id/, 'the error names the bad input');
  assert.doesNotMatch(view.message, /Unknown column|NaN/, 'no driver NaN error leaks');
  const contacts = await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id = ?', [t.workspaceId]);
  assert.equal(Number(contacts.n), 1, 'only the seeded manual contact exists — nothing was pushed');
});
