// Drive-test friction batch (2026-12-19) — draft bid/estimate writes are draft-class
// (Tier 2) in the policy classifier, so an AI driver can draft without halting for
// owner approval; sends, payment records, shares and deletes on the same tools keep
// their Tier 3 classification. Also pins the brief's Brain note to the actual Brain
// status (an empty Brain must not claim to be searchable).
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_draft_family
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-draft-family';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');
const { assembleBrief } = await import('../src/harness/brief.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `draftfam-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `Draft Family Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `draftfam-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'draft family test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row };
};

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- classification fixtures (pure) ----------------

test('classification fixtures: draft bid/estimate writes are Tier 2 draft-class', () => {
  const c = (tool, action) => P.classifyCall({ tool, action, run: true, args: {} });
  for (const a of ['add-bid', 'pick-bid']) {
    assert.equal(c('field/job', a).tier, 2, `field/job ${a}`);
    assert.equal(c('field/job', a).classified_by, 'draft-family');
  }
  for (const a of ['item-save', 'plan-add', 'plan-rename', 'rename', 'totals-edit', 'lines-import', 'shape-save', 'area-save', 'revision-create']) {
    assert.equal(c('field/estimate', a).tier, 2, `field/estimate ${a}`);
    assert.equal(c('field/estimate', a).classified_by, 'draft-family');
  }
  assert.equal(c('field/estimates', 'create').tier, 2, 'estimate create stays Tier 2');
  for (const [tool, a] of [['field/proposals', 'create-proposal'], ['field/proposals', 'copy-proposal'], ['field/proposal', 'update-proposal']]) {
    assert.equal(c(tool, a).tier, 2, `${tool} ${a}`);
    assert.equal(c(tool, a).classified_by, 'draft-family');
  }
});

test('classification fixtures: sends, payments, shares and deletes on the same tools stay Tier 3', () => {
  const c = (tool, action) => P.classifyCall({ tool, action, run: true, args: {} });
  for (const [tool, a] of [
    ['field/proposal', 'send-proposal'], ['field/proposal', 'send-change-order'], ['field/proposal', 'email-change-order'],
    ['field/estimate', 'payment'], ['field/estimate', 'share-grant'], ['field/estimate', 'share-revoke'], ['field/estimate', 'share-copy'],
    ['field/estimate', 'delete'], ['field/estimate', 'item-delete'], ['field/estimate', 'plan-delete'],
    ['field/job', 'mark-paid'], ['field/job', 'mark-ar-paid'], ['field/job', 'add-cost'], ['field/job', 'draft-from-unbilled'],
    ['field/proposals', 'delete-proposal'], ['field/proposal', 'mark-outcome'],
  ]) {
    assert.equal(c(tool, a).tier, 3, `${tool} ${a} must stay Tier 3`);
  }
});

test('classification fixtures: an owner tier override still wins over the draft-family rule', () => {
  const c = P.classifyCall({ tool: 'field/job', action: 'add-bid', run: true, args: {}, policy: { tier_overrides: { 'field/job': 3 } } });
  assert.equal(c.tier, 3);
  assert.equal(c.classified_by, 'owner_override');
});

// ---------------- gateway integration ----------------

async function seedJob(auth, t) {
  const res = await runTool({ auth, toolkit: 'field', slug: 'board', args: { project: t.projectId, run: true, confirm: true, action: 'create', params: { customer_name: 'Dana Sample', description: 'ZZ draft family test job' } } });
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
  const jobId = Number(res.body.result?.id);
  assert.ok(jobId > 0, 'job created');
  return jobId;
}

test('add-bid and pick-bid execute as drafts under the policy gateway (no approval queue)', async () => {
  const t = await tenant();
  const auth = await keyAuth(t);
  const jobId = await seedJob(auth, t);
  const bid = await runTool({ auth, toolkit: 'field', slug: 'job', args: { project: t.projectId, run: true, confirm: true, action: 'add-bid', params: { job_id: jobId, label: 'Option A', amount: '450' } } });
  assert.equal(bid.status, 200, JSON.stringify(bid.body).slice(0, 300));
  assert.notEqual(bid.body.state, 'queued', 'add-bid executes instead of queueing');
  const rows = await q('SELECT * FROM field_bids WHERE workspace_id=? AND job_id=?', [t.workspaceId, jobId]);
  assert.equal(rows.length, 1, 'the bid option exists');
  assert.equal(Number(rows[0].amount_cents), 45000);
  const pick = await runTool({ auth, toolkit: 'field', slug: 'job', args: { project: t.projectId, run: true, confirm: true, action: 'pick-bid', params: { bid_id: Number(rows[0].id) } } });
  assert.equal(pick.status, 200, JSON.stringify(pick.body).slice(0, 300));
  assert.notEqual(pick.body.state, 'queued', 'pick-bid executes instead of queueing');
  const job = await one('SELECT price_cents FROM field_jobs WHERE id=? AND workspace_id=?', [jobId, t.workspaceId]);
  assert.equal(Number(job.price_cents), 45000, 'the picked option set the internal job price');
  // Above the owner's approval threshold ($500 in the default policy), a draft bid
  // still queues — but for the AMOUNT rule, not the old unclassified default.
  const big = await runTool({ auth, toolkit: 'field', slug: 'job', args: { project: t.projectId, run: true, confirm: true, action: 'add-bid', params: { job_id: jobId, label: 'Option B', amount: '850' } } });
  assert.equal(big.status, 202, 'an over-threshold draft bid queues');
  assert.match(big.body.message, /above the \$500 approval threshold/, 'the queue reason is the owner amount rule, not classification');
});

test('estimate create + rename execute as drafts; share and send on the family still queue Tier 3', async () => {
  const t = await tenant();
  const auth = await keyAuth(t);
  const jobId = await seedJob(auth, t);
  const est = await runTool({ auth, toolkit: 'field', slug: 'estimates', args: { project: t.projectId, run: true, confirm: true, action: 'create', params: { job_id: jobId, name: 'Draft estimate' } } });
  assert.equal(est.status, 200, JSON.stringify(est.body).slice(0, 300));
  const estId = Number(est.body.result?.id);
  assert.ok(estId > 0, 'estimate created (executed, not queued)');
  const estRow = await one('SELECT name FROM field_estimates WHERE id=? AND workspace_id=?', [estId, t.workspaceId]);
  assert.equal(estRow.name, 'Draft estimate');
  const ren = await runTool({ auth, toolkit: 'field', slug: 'estimate', args: { project: t.projectId, run: true, confirm: true, action: 'rename', params: { id: estId, revision: 1, name: 'Renamed estimate' } } });
  assert.equal(ren.status, 200, JSON.stringify(ren.body).slice(0, 300));
  const renamed = await one('SELECT name FROM field_estimates WHERE id=? AND workspace_id=?', [estId, t.workspaceId]);
  assert.equal(renamed.name, 'Renamed estimate', 'estimate rename executed as a draft write (not queued)');
  const share = await runTool({ auth, toolkit: 'field', slug: 'estimate', args: { project: t.projectId, run: true, confirm: true, action: 'share-grant', params: { id: estId } } });
  assert.equal(share.status, 202, 'share-grant is queued, not executed');
  assert.equal(share.body.state, 'queued');
  const send = await runTool({ auth, toolkit: 'field', slug: 'proposal', args: { project: t.projectId, run: true, confirm: true, action: 'send-proposal', params: { id: 1 } } });
  assert.equal(send.status, 202, 'send-proposal is queued, not executed');
  assert.equal(send.body.state, 'queued');
});

// ---------------- brief Brain note ----------------

test('brief Brain note tells the truth when the Brain is empty', async () => {
  const t = await tenant();
  const brief = await assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: {} });
  assert.equal(brief.brain.status, 'empty');
  assert.match(brief.brain.note, /empty/i, 'the note says the Brain is empty');
  assert.doesNotMatch(brief.brain.note, /Search it/, 'the note must not send the driver to search an empty Brain');
});
