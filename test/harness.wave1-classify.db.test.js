// KW Wave 1 classification fix (Dec 24, 2026): the Wave 1 crm/contacts actions were never
// added to the harness policy classification table in src/harness/policy.js, so EVERY one of
// them — including the pure reads `health`, `never-contacted`, `summary`, `timeline` — fell
// through to the unclassified-write default (Tier 3) for API-key callers and queued an owner
// approval instead of executing. The Wave 1 landing's live proof hit exactly this: key #16
// calling `health` / `never-contacted` on Project 2 queued stray approvals #662/#663 and
// returned no data. (The Tier 2 the build intended for summarize lived only in the tier the
// summarize-stale handler passes to queueApproval for the batch approval it files — the
// gateway table never classified the actions themselves, which also meant an owner-approved
// summarize-batch approval re-classified Tier 3 > filed Tier 2 at execution and would refuse
// policy_tier_raised.)
//
// This suite pins the deliberate table (KW Wave 1 classification, Dec 24, 2026):
//   reads  (Tier 0): health, never-contacted, summary, timeline — pure reads, no writes.
//   Tier 1: worklist-skip — a disposition marker only; no record, no artifact, reversible.
//   Tier 2: recompute-health (queues the project-wide cache stamp), worklist-call (writes a
//     call-log record), worklist-text (saves a message DRAFT — never sends — plus the
//     disposition), worklist-contacted (disposition + may create an assigned follow-up),
//     summarize / summarize-stale / summarize-batch (Tier 2 as the build intended).
// And the safety default is untouched: a genuinely new unclassified action still classifies
// Tier 3 and still queues — the fix names actions, it does not widen the default.
// Run with its own database (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w1c';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w1c-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W1C Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w1c-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w1c test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const approvals = async (t) => Number((await one('SELECT COUNT(*) AS n FROM harness_approvals WHERE workspace_id = ?', [t.workspaceId]))?.n || 0);
const call = (t, action, auth) => P.evaluateCall({
  workspaceId: t.workspaceId, projectId: t.projectId, tool: 'crm/contacts', action, run: true,
  args: { project: t.projectId, run: true, action, params: {} }, auth,
});

const READS = ['health', 'never-contacted', 'summary', 'timeline'];
const WRITES = {
  'recompute-health': 2, 'worklist-call': 2, 'worklist-text': 2, 'worklist-skip': 1,
  'worklist-contacted': 2, 'summarize': 2, 'summarize-stale': 2, 'summarize-batch': 2,
};

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- classification fixtures (pure) ----------------

test('pure: the Wave 1 reads classify Tier 0 in the crm/contacts table', () => {
  for (const a of READS) {
    const c = P.classifyCall({ tool: 'crm/contacts', action: a, run: true });
    assert.equal(c.tier, 0, `${a} is a pure read (live compute / stored-row read, no writes)`);
    assert.equal(c.classified_by, 'crm-contacts', `${a} is classified by the deliberate table, not a fall-through`);
  }
});

test('pure: the Wave 1 writes classify at their deliberate tiers', () => {
  for (const [a, tier] of Object.entries(WRITES)) {
    const c = P.classifyCall({ tool: 'crm/contacts', action: a, run: true });
    assert.equal(c.tier, tier, `${a} = Tier ${tier}`);
    assert.equal(c.classified_by, 'crm-contacts', `${a} is classified by the deliberate table`);
  }
  // The batch approval summarize-stale files is stored at Tier 2; the gateway must not
  // classify the executed action HIGHER than the tier it was filed at, or claimAndExecute
  // refuses it policy_tier_raised after the owner has already approved it.
  assert.ok(P.classifyCall({ tool: 'crm/contacts', action: 'summarize-batch', run: true }).tier <= 2,
    'summarize-batch classifies at or below the Tier 2 its approvals are filed at');
});

test('pure: the safety default is untouched — a genuinely new action still defaults to Tier 3', () => {
  const c = P.classifyCall({ tool: 'crm/contacts', action: 'wave2-frobnicate', run: true, args: { tier: 0, confirm: true } });
  assert.equal(c.tier, 3, 'an unlisted crm/contacts action still defaults to Tier 3 (model-supplied tier cannot lower it)');
  assert.match(c.reason, /unclassified write action 'wave2-frobnicate' defaults to Tier 3/);
  assert.equal(P.classifyCall({ tool: 'seo/audit', action: 'frobnicate', run: true }).tier, 3, 'the default is global, not a crm/contacts carve-out');
  // Neighbouring pre-existing crm/contacts actions keep the classification they had:
  // the table names the Wave 1 actions only and does not swallow the tool.
  assert.equal(P.classifyCall({ tool: 'crm/contacts', action: 'add-note', run: true }).tier, 1, 'add-note keeps its generic Tier 1');
  assert.equal(P.classifyCall({ tool: 'crm/contacts', action: 'create', run: true }).tier, 2, 'create keeps its generic Tier 2');
  assert.equal(P.classifyCall({ tool: 'crm/contacts', action: 'send', run: true }).tier, 3, 'send keeps its generic Tier 3');
});

// ---------------- the gateway (API-key caller) ----------------

test('gateway: an API key executes every Wave 1 read directly — no approval queued', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const before = await approvals(t);
  for (const a of READS) {
    const d = await call(t, a, auth);
    assert.equal(d.tier, 0, `${a} classifies Tier 0 at the gateway`);
    assert.equal(d.decision, 'allow', `${a} executes directly instead of queueing (on main this queues)`);
    assert.equal(d.approval, null, `${a} creates no approval row`);
  }
  assert.equal(await approvals(t), before, 'the approval queue is untouched by the reads');
});

test('gateway: the Wave 1 writes keep their gates — scope gate for Tier 2, queue for the unclassified', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const before = await approvals(t);
  for (const [a, tier] of Object.entries(WRITES)) {
    const d = await call(t, a, auth);
    assert.equal(d.tier, tier, `${a} classifies Tier ${tier} at the gateway`);
    assert.equal(d.decision, 'allow', `${a} executes for a write-scoped key at its classified tier`);
    assert.equal(d.approval, null, `${a} queues nothing at its classified tier`);
  }
  assert.equal(await approvals(t), before, 'classified writes queue nothing for a write-scoped key');

  // The Tier 2 gate is real: a key WITHOUT the write scope is refused, not queued, not run.
  const { auth: readKey } = await keyAuth(t, ['read', 'run']);
  for (const a of ['recompute-health', 'worklist-call', 'worklist-text', 'worklist-contacted', 'summarize', 'summarize-batch']) {
    const d = await call(t, a, readKey);
    assert.equal(d.decision, 'refuse', `${a} refuses a key without the write scope`);
    assert.equal(d.code, 'key_scope', `${a} refuses as key_scope`);
  }
  // The Tier 1 disposition is Tier 1 like every Tier 1 action: auto, logged, no scope gate.
  const skip = await call(t, 'worklist-skip', readKey);
  assert.equal(skip.tier, 1); assert.equal(skip.decision, 'allow', 'worklist-skip stays a Tier 1 internal marker');

  // And the safety default still catches end-to-end: an unclassified action queues.
  const un = await call(t, 'wave2-frobnicate', auth);
  assert.equal(un.tier, 3, 'the invented action classifies Tier 3 at the gateway');
  assert.equal(un.decision, 'queue', 'the invented action still queues for the owner');
  assert.ok(un.approval?.id, 'the caller learns the approval id');
  assert.equal(await approvals(t), before + 1, 'only the unclassified action queued an approval');
});

// ---------------- end to end through dispatch (the production proof shape) ----------------

test('end to end: a key calling crm/contacts health gets data back, not an approval id', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const before = await approvals(t);
  const res = await runTool({ auth, toolkit: 'crm', slug: 'contacts', args: { project: t.projectId, run: true, action: 'health', params: {} } });
  assert.equal(res.status, 200, 'health executes through dispatch (on main this is a 202 queue)');
  assert.equal(res.body?.approval_id, undefined, 'no approval id is returned');
  const payload = res.body?.result ?? res.body;
  assert.equal(typeof payload?.contacts, 'number', 'the project health roll-up came back');
  assert.ok(payload?.coverage && typeof payload.coverage === 'object', 'per-field coverage came back');
  const nc = await runTool({ auth, toolkit: 'crm', slug: 'contacts', args: { project: t.projectId, run: true, action: 'never-contacted', params: {} } });
  assert.equal(nc.status, 200, 'never-contacted executes through dispatch');
  assert.equal(nc.body?.approval_id, undefined, 'no approval id is returned');
  const ncPayload = nc.body?.result ?? nc.body;
  assert.equal(typeof ncPayload?.total, 'number', 'the never-contacted count came back');
  assert.equal(await approvals(t), before, 'no approvals were queued by either read');
});
