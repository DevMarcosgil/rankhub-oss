// GTM Phase 3 completion — the draft-send executor (Dec 24, 2026).
// The Phase 3 drafter queues draft approvals with payload kind
// 'outreach-draft', but until this build NO executor existed for them:
// executionIdentity refused kind !== 'tool' with payload_mismatch, so
// approving any of the 192 live drafts (#441-#632) was a refused no-op
// and the approval stayed pending forever. This suite pins the built
// contract:
//   (a) approving a draft approval EXECUTES: exactly one real CRM
//       message (byte-identical to the approved draft) + the draft is
//       attached to ONE Tier-3 batch send approval per campaign+touch;
//   (b) the batch decision delivers through deliver() — a no-email
//       contact refuses cleanly per-contact (logged, message blocked)
//       and the rest of the batch still sends;
//   (c) a suppressed contact and a quiet-hours contact refuse/queue at
//       the send gate even with BOTH approvals granted;
//   (d) double execution — the same approval decided twice, the
//       executor invoked twice, a drafter re-run's fresh approval for
//       the same entity_ref — never duplicates a message or a send;
//   (e) Tier 3 stays owner-only: no delegation grant can be created
//       for draft-send or for the batch send, and a forged grant
//       written straight into the policy record decides neither;
//   (f) rejected / expired draft approvals create nothing.
// Run with its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3321/rankhub_test_draftsend
//     node scripts/quiet.mjs -- node --test test/gtm.draft-send.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_DELEGATION = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-draftsend';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey, parseKeyScopes } = await import('../src/api/keys.js');
const P = await import('../src/harness/policy.js');
const out = await import('../src/crm/email-out.js');
const { emailDigest } = await import('../src/harness/approval-identity.js');

let sent = [];
const fake = async (m) => { sent.push(m); return { sent: true, response: '250 ok FAKE' }; };
before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { out.setTransport(null); await closePool(); });
beforeEach(async () => { await resetTables(); sent = []; out.setTransport(fake, { configured: true }); });

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `ds-${seq}@example.com`, password: 'longenough123', workspaceName: `DS Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `ds-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
const decide = (t, approval) => P.executeApproval(t.workspaceId, approval.id, { auth: ownerAuth(t), projectId: t.projectId, reviewHash: approval.review_hash });
const emailOn = (t) => q(`INSERT INTO crm_workspace_settings (workspace_id, outbound_email, quiet_start, quiet_end, track_opens, sender_email) VALUES (?,1,'00:00','00:00',0,'office@roof.example')
  ON DUPLICATE KEY UPDATE outbound_email=1, quiet_start='00:00', quiet_end='00:00', sender_email='office@roof.example'`, [t.workspaceId]);

async function contact(t, { name = 'Dana Miller', email = 'dana@miller.example', phone = '' } = {}) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company) VALUES (?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, name, email, phone, 'Miller Roofing']);
  return Number(r.insertId);
}

// Queue a draft approval in the EXACT shape the Phase 3 drafter writes
// (src/gtm/draft-runner.js): Tier 2, kind 'outreach-draft', entity_ref
// is the exactly-once key.
const CAMPAIGN = 4242;
async function queueDraft(t, contactId, touch = 1, { channel = 'email', subject = 'A small ask for Miller Roofing', body = 'Dana — a short opener. The offer line, verbatim.' } = {}) {
  return P.queueApproval(t.workspaceId, {
    projectId: t.projectId, tool: 'gtm-harness', action: 'draft-send',
    entityRef: `gtm-draft:${CAMPAIGN}:${contactId}:${touch}`,
    payload: { kind: 'outreach-draft', campaign_id: CAMPAIGN, contact_id: contactId, touch, channel, subject, body, citations: { pattern: 'small-ask', enrichmentFields: [] } },
    requester: { runner: 'activation-drafter', user_id: t.userId },
    tier: 2, reason: `Activation draft, touch ${touch} of 3, for campaign #${CAMPAIGN} — drafted by the runner; a human approves before anything is sent.`,
    facts: ['pattern: small-ask', `contact: ${contactId}`, `touch: ${touch} of 3`],
  });
}
const messagesOf = (t) => q('SELECT * FROM crm_messages WHERE workspace_id = ? AND project_id = ? ORDER BY id', [t.workspaceId, t.projectId]);
const claimsOf = (t) => q('SELECT * FROM gtm_draft_sends WHERE workspace_id = ? AND project_id = ? ORDER BY id', [t.workspaceId, t.projectId]);

// ---------------- (a) execution materializes the draft ----------------

test('(a) approving a draft approval executes: one CRM message, byte-identical, attached to one Tier-3 batch', async () => {
  const t = await tenant();
  const cid = await contact(t, {});
  const draft = await queueDraft(t, cid, 1);
  const done = await decide(t, draft);
  assert.equal(done.approval.status, 'executed', 'the payload_mismatch refusal is gone for this kind');
  assert.equal(done.result.body.state, 'message_queued_for_send');

  const msgs = await messagesOf(t);
  assert.equal(msgs.length, 1, 'exactly one CRM message was created');
  const m = msgs[0];
  assert.equal(m.channel, 'email');
  assert.equal(m.direction, 'outbound');
  assert.equal(m.status, 'draft', 'the message waits for the Tier-3 send decision — it is NOT sent');
  assert.equal(m.destination, 'dana@miller.example');
  assert.equal(m.subject, 'A small ask for Miller Roofing');
  assert.equal(m.body, 'Dana — a short opener. The offer line, verbatim.', 'the message is the approved draft, byte for byte');
  assert.equal(sent.length, 0, 'nothing went out on the draft decision alone');

  const claims = await claimsOf(t);
  assert.equal(claims.length, 1);
  assert.equal(Number(claims[0].message_id), Number(m.id));
  assert.equal(Number(claims[0].approval_id), Number(draft.id));

  const batch = await P.getApproval(t.workspaceId, Number(claims[0].batch_approval_id));
  assert.ok(batch, 'a batch send approval exists');
  assert.equal(batch.status, 'pending');
  assert.equal(Number(batch.tier), 3, 'the send gate is Tier 3');
  assert.equal(batch.tool, 'crm/email-out');
  assert.equal(batch.action, 'send');
  assert.equal(batch.payload.kind, 'email_send');
  assert.equal(batch.entity_ref, `gtm-send:${CAMPAIGN}:1`);
  assert.equal(batch.payload.messages.length, 1);
  const entry = batch.payload.messages[0];
  assert.equal(Number(entry.message_id), Number(m.id));
  const joined = await one('SELECT m.*, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id = m.conversation_id AND v.workspace_id = m.workspace_id WHERE m.id = ?', [m.id]);
  joined.attachment_manifest = []; // no attachments: the manifest deliver() attaches before its own digest check
  assert.equal(entry.email_digest, emailDigest(joined), 'the batch binds the exact message content by digest');
});

test('(a2) two drafts of the same touch share ONE batch; a different touch gets its own', async () => {
  const t = await tenant();
  const a = await contact(t, { name: 'A Co', email: 'a@a.example' });
  const b = await contact(t, { name: 'B Co', email: 'b@b.example' });
  await decide(t, await queueDraft(t, a, 1));
  await decide(t, await queueDraft(t, b, 1));
  await decide(t, await queueDraft(t, a, 2));
  const batches = await q("SELECT * FROM harness_approvals WHERE workspace_id = ? AND tool = 'crm/email-out' AND action = 'send' AND status = 'pending'", [t.workspaceId]);
  assert.equal(batches.length, 2, 'one batch per campaign+touch');
  const byRef = new Map(batches.map((r) => [r.entity_ref, typeof r.payload_json === 'string' ? JSON.parse(r.payload_json) : r.payload_json]));
  assert.equal(byRef.get(`gtm-send:${CAMPAIGN}:1`).messages.length, 2);
  assert.equal(byRef.get(`gtm-send:${CAMPAIGN}:2`).messages.length, 1);
  assert.equal((await messagesOf(t)).length, 3);
});

test('(a3) the launch-checklist draft executes as a recorded confirmation and creates nothing', async () => {
  const t = await tenant();
  const chk = await P.queueApproval(t.workspaceId, {
    projectId: t.projectId, tool: 'gtm-harness', action: 'draft-send',
    entityRef: `gtm-draft:${CAMPAIGN}:checklist`,
    payload: { kind: 'launch-checklist', title: 'Launch checklist', items: ['DNC scrub runs in the send path'] },
    requester: { runner: 'activation-drafter', user_id: t.userId }, tier: 2, reason: 'checklist fixture', facts: [],
  });
  const done = await decide(t, chk);
  assert.equal(done.approval.status, 'executed');
  assert.equal(done.result.body.state, 'checklist_confirmed');
  assert.equal((await messagesOf(t)).length, 0);
  assert.equal((await claimsOf(t)).length, 0);
});

// ---------------- (b) the batch decision delivers through deliver() ----------------

test('(b) batch decision: the good contact sends; the no-email contact refuses per-contact and the batch continues', async () => {
  const t = await tenant();
  await emailOn(t);
  const good = await contact(t, { name: 'Good Co', email: 'good@good.example' });
  const noEmail = await contact(t, { name: 'NoEmail Co', email: '' });
  await decide(t, await queueDraft(t, good, 1));
  await decide(t, await queueDraft(t, noEmail, 1));
  const claims = await claimsOf(t);
  assert.equal(claims.length, 2);
  const batch = await P.getApproval(t.workspaceId, Number(claims[0].batch_approval_id));
  assert.equal(batch.payload.messages.length, 2, 'both drafts ride the one batch');

  const done = await decide(t, batch);
  assert.equal(done.approval.status, 'executed');
  assert.equal(done.result.body.state, 'batch_complete');
  assert.equal(done.result.body.sent, 1, 'exactly one send');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'good@good.example');

  const msgs = await messagesOf(t);
  const goodMsg = msgs.find((m) => m.destination === 'good@good.example');
  const noMsg = msgs.find((m) => Number(m.id) === Number(claims.find((c) => Number(c.contact_id) === noEmail).message_id));
  assert.equal(goodMsg.status, 'sent');
  assert.equal(noMsg.status, 'blocked', 'the no-email message is blocked, never faked as sent');
  assert.match(noMsg.blocked_reason, /No valid email address/);
  const outcomes = Object.fromEntries(done.result.body.outcomes.map((o) => [Number(o.message_id), o]));
  assert.equal(outcomes[Number(goodMsg.id)].status, 'sent');
  assert.equal(outcomes[Number(noMsg.id)].status, 'blocked');
  assert.match(outcomes[Number(noMsg.id)].reason, /No valid email address/, 'the refusal is recorded on the batch result, per contact');
});

// ---------------- (c) the send gate still rules at delivery time ----------------

test('(c) suppressed and quiet-hours contacts refuse at the send gate even with both approvals granted', async () => {
  const t = await tenant();
  await emailOn(t);
  const sup = await contact(t, { name: 'Sup Co', email: 'sup@sup.example' });
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?, 'email', ?, ?, 'sup@sup.example', 'revoked', 1, 'test fixture')",
    [sup, t.workspaceId, t.projectId]);
  await decide(t, await queueDraft(t, sup, 1));
  let claims = await claimsOf(t);
  const batch1 = await P.getApproval(t.workspaceId, Number(claims[0].batch_approval_id));
  const done1 = await decide(t, batch1);
  assert.equal(done1.result.body.sent, 0);
  assert.equal(sent.length, 0, 'a suppressed address is never mailed');
  let msgs = await messagesOf(t);
  assert.equal(msgs[0].status, 'blocked');
  assert.match(msgs[0].blocked_reason, /suppressed|opted out/i);

  // Quiet hours: a window that covers "now" in the contact's own zone.
  const quietC = await contact(t, { name: 'Quiet Co', email: 'quiet@quiet.example' });
  await q("UPDATE crm_contacts SET timezone = 'UTC' WHERE id = ?", [quietC]);
  const now = new Date();
  const hh = (d) => String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
  await q("UPDATE crm_workspace_settings SET quiet_start = ?, quiet_end = ?, quiet_tz = 'UTC' WHERE workspace_id = ?",
    [hh(new Date(now.getTime() - 3600000)), hh(new Date(now.getTime() + 3600000)), t.workspaceId]);
  await decide(t, await queueDraft(t, quietC, 2));
  claims = await claimsOf(t);
  const claim2 = claims.find((c) => Number(c.contact_id) === quietC);
  const batch2 = await P.getApproval(t.workspaceId, Number(claim2.batch_approval_id));
  const done2 = await decide(t, batch2);
  assert.equal(done2.result.body.sent, 0);
  assert.equal(done2.result.body.queued, 1, 'quiet hours queue the send instead of sending');
  const qmsg = (await messagesOf(t)).find((m) => Number(m.id) === Number(claim2.message_id));
  assert.equal(qmsg.status, 'queued');
  assert.equal(sent.length, 0);
});

// ---------------- (d) idempotency ----------------

test('(d) double execution never duplicates a message, a batch entry, or a send', async () => {
  const t = await tenant();
  await emailOn(t);
  const cid = await contact(t, {});
  const draft = await queueDraft(t, cid, 1);
  const done = await decide(t, draft);
  assert.equal(done.approval.status, 'executed');

  // The same approval cannot be decided twice (the claim guard).
  await assert.rejects(decide(t, await P.getApproval(t.workspaceId, draft.id)), (e) => e.code === 'already_decided');

  // The executor itself is idempotent: a direct second invocation (a
  // retry after a crash between execute and record) reuses the claim.
  const { executeDraftApproval } = await import('../src/gtm/draft-send.js');
  const again = await executeDraftApproval(t.workspaceId, await P.getApproval(t.workspaceId, draft.id), { decidedBy: { kind: 'session', user_id: t.userId } });
  assert.equal(Number(again.body.message_id), Number(done.result.body.message_id));
  assert.equal((await messagesOf(t)).length, 1, 'still exactly one message');
  let claims = await claimsOf(t);
  assert.equal(claims.length, 1);
  const batch = await P.getApproval(t.workspaceId, Number(claims[0].batch_approval_id));
  assert.equal(batch.payload.messages.length, 1, 'the message is not appended to its batch twice');

  // A drafter re-run queues a FRESH approval for the same entity_ref
  // (the runner dedupes pending only). Approving that one must reuse
  // the same message and the same batch entry — never a second send.
  const draft2 = await queueDraft(t, cid, 1);
  const done2 = await decide(t, draft2);
  assert.equal(done2.approval.status, 'executed');
  assert.equal(Number(done2.result.body.message_id), Number(done.result.body.message_id));
  assert.equal((await messagesOf(t)).length, 1);
  assert.equal((await claimsOf(t)).length, 1);

  const batchDone = await decide(t, await P.getApproval(t.workspaceId, batch.id));
  assert.equal(batchDone.result.body.sent, 1);
  assert.equal(sent.length, 1, 'one send total, however the approvals were re-run');
});

// ---------------- (e) Tier 3 is never delegable ----------------

test('(e) no grant covers draft-send or the batch send — not at creation, not forged', async () => {
  const t = await tenant();
  // Classification: draft-send is deliberately Tier 3 in the GTM table.
  assert.equal(P.classifyCall({ tool: 'grow/gtm-harness', action: 'draft-send', run: true }).tier, 3);
  await assert.rejects(
    P.createDelegationGrant(t.workspaceId, { label: 'drafts', classes: [{ tool: 'grow/gtm-harness', actions: ['draft-send'] }], instruction_ref: 'test' }, { auth: ownerAuth(t) }),
    (e) => e.code === 'grant_covers_tier3');
  await assert.rejects(
    P.createDelegationGrant(t.workspaceId, { label: 'sends', classes: [{ tool: 'crm/email-out', actions: ['send'] }], instruction_ref: 'test' }, { auth: ownerAuth(t) }),
    (e) => e.code === 'grant_covers_tier3');

  // A forged grant written straight into the policy record still decides
  // neither the draft approval nor the batch send approval: both payload
  // kinds are non-'tool', and non-tool kinds are never delegable.
  await P.savePolicy(t.workspaceId, { delegation_grants: [{
    id: 'dg_forged_ds', label: 'forged', classes: [{ tool: 'grow/gtm-harness', actions: ['draft-send'] }, { tool: 'crm/email-out', actions: ['send'] }],
    project_ids: null, max_amount_usd: null, instruction_ref: 'forged', created_by: t.userId, created_at: new Date().toISOString(), expires_at: null, revoked_at: null,
  }] }, { userId: t.userId });
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'ds agent', scopes: ['read', 'run', 'write'], maxSpendUsdMonth: 50 });
  const keyRow = await one('SELECT * FROM api_keys WHERE id = ?', [k.id]);
  const agentAuth = { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseKeyScopes(keyRow.scopes), apiKeyId: k.id, apiKey: keyRow };

  const cid = await contact(t, {});
  const draft = await queueDraft(t, cid, 1);
  await assert.rejects(
    P.decideApprovalUnderGrant(t.workspaceId, draft.id, { auth: agentAuth, projectId: t.projectId }),
    (e) => e.code === 'not_delegable_kind');
  assert.equal((await P.getApproval(t.workspaceId, draft.id)).status, 'pending', 'the draft still waits for the owner personally');

  await decide(t, draft); // the owner executes it; the batch queues
  const claims = await claimsOf(t);
  const batch = await P.getApproval(t.workspaceId, Number(claims[0].batch_approval_id));
  await assert.rejects(
    P.decideApprovalUnderGrant(t.workspaceId, batch.id, { auth: agentAuth, projectId: t.projectId }),
    (e) => e.code === 'not_delegable_kind');
  assert.equal((await P.getApproval(t.workspaceId, batch.id)).status, 'pending', 'the send still waits for the owner personally');
  assert.equal(sent.length, 0);
});

// ---------------- (f) reject / expire create nothing ----------------

test('(f) a rejected draft and an expired draft create no message, no claim, no batch', async () => {
  const t = await tenant();
  const cid = await contact(t, {});
  const draft = await queueDraft(t, cid, 1);
  const rejected = await P.rejectApproval(t.workspaceId, draft.id, { auth: ownerAuth(t), projectId: t.projectId, reviewHash: draft.review_hash, note: 'not this one' });
  assert.equal(rejected.status, 'rejected');
  assert.equal((await messagesOf(t)).length, 0);
  assert.equal((await claimsOf(t)).length, 0);

  const stale = await P.queueApproval(t.workspaceId, {
    projectId: t.projectId, tool: 'gtm-harness', action: 'draft-send',
    entityRef: `gtm-draft:${CAMPAIGN}:${cid}:2`,
    payload: { kind: 'outreach-draft', campaign_id: CAMPAIGN, contact_id: cid, touch: 2, channel: 'email', subject: 's', body: 'b', citations: {} },
    requester: { runner: 'activation-drafter', user_id: t.userId }, tier: 2, reason: 'stale fixture', facts: [],
    expiresAt: new Date(Date.now() - 60000),
  });
  await assert.rejects(decide(t, stale), (e) => e.code === 'approval_expired');
  assert.equal((await P.getApproval(t.workspaceId, stale.id)).status, 'expired');
  assert.equal((await messagesOf(t)).length, 0);
  assert.equal((await claimsOf(t)).length, 0);
  const batches = await q("SELECT COUNT(*) AS n FROM harness_approvals WHERE workspace_id = ? AND tool = 'crm/email-out'", [t.workspaceId]);
  assert.equal(Number(batches[0].n), 0, 'no batch approval was ever queued');
});

// ---------------- (g)-(i) the drafter's channel rule, driven end to end ----------------
// The executor tests above queue drafts by hand with channel:'email'.
// These drive the REAL drafter (runDrafter) over the production list
// shape — a list that is almost entirely phone-only — which is where
// the 192-draft defect lived: the drafter inferred each draft's
// channel from the contact's own data (phone + no email -> 'text'),
// and text drafts return from executeDraftApproval before
// attachToBatch is ever called, so 186 of campaign #1's 192 drafts
// materialized as SMS drafts no batch ever captured. A draft's
// channel is a property of the campaign's sequence (runner config),
// never of a contact's missing data.
const gtm = await import('../src/gtm/store.js');
const runnerStore = await import('../src/gtm/runner-store.js');
const draftRunner = await import('../src/gtm/draft-runner.js');

const DRAFTER_TAG = 'draft-batch-list';
async function drafterCampaign(t, { touches = 3 } = {}) {
  const S = { workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId };
  const { id } = await gtm.createCampaign(S, { name: 'Draft Batch Campaign' });
  await gtm.saveIcp(S, id, { who: 'roofing company owners', pain: 'chasing storm leads by hand', outcome: 'a booked-out repair calendar', timeframe: '90 days', excluded: '' });
  const detail = await gtm.campaignDetail(S, id);
  const itemId = detail.layers.find((l) => l.no === 4).items[0].id;
  await runnerStore.attachRunner(S, { itemId, runnerKey: 'activation-drafter', mode: 'assisted', config: { listTag: DRAFTER_TAG, touches } });
  return { S, campaignId: id, itemId };
}
async function taggedContact(t, { name, email = null, phone = '' }) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company) VALUES (?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, name, email, phone, 'Fixture Co']);
  const id = Number(r.insertId);
  await q('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [t.workspaceId, id, DRAFTER_TAG]);
  return id;
}
async function executeDraftByRef(t, ref) {
  const row = await one("SELECT id FROM harness_approvals WHERE workspace_id = ? AND entity_ref = ? AND status = 'pending' ORDER BY id DESC", [t.workspaceId, ref]);
  assert.ok(row, `a pending draft exists for ${ref}`);
  return decide(t, await P.getApproval(t.workspaceId, Number(row.id)));
}
const batchesOf = async (t) => {
  const rows = await q("SELECT * FROM harness_approvals WHERE workspace_id = ? AND project_id = ? AND tool = 'crm/email-out' AND action = 'send' ORDER BY id", [t.workspaceId, t.projectId]);
  return rows.map((r) => ({ id: Number(r.id), status: r.status, entity_ref: r.entity_ref, payload: typeof r.payload_json === 'string' ? JSON.parse(r.payload_json) : r.payload_json }));
};
const decideBatch = async (t, batchId) => decide(t, await P.getApproval(t.workspaceId, batchId));
const membershipOf = (batches) => {
  const m = new Map();
  for (const b of batches) for (const e of b.payload.messages) m.set(Number(e.message_id), (m.get(Number(e.message_id)) || 0) + 1);
  return m;
};

test('(g) the 192-pattern: the real drafter over 64 phone-heavy contacts batches every touch of every contact', async () => {
  const t = await tenant();
  await emailOn(t);
  const { S, campaignId, itemId } = await drafterCampaign(t);
  const phoneOnly = [];
  for (let i = 0; i < 62; i++) phoneOnly.push(await taggedContact(t, { name: `Phone Co ${i}`, phone: `555-01${String(i).padStart(2, '0')}` }));
  const neither = [];
  for (let i = 0; i < 2; i++) neither.push(await taggedContact(t, { name: `Ghost Co ${i}` }));
  const all = [...phoneOnly, ...neither];

  const run = await draftRunner.runDrafter(S, { campaignId, itemId, confirm: true, actorId: t.userId });
  assert.equal(run.created, 192, 'the drafter queues 64 contacts x 3 touches');

  const ref = (cid, touch) => `gtm-draft:${campaignId}:${cid}:${touch}`;
  // Bursts 1-2: touches 1 and 2 for every contact.
  for (const touch of [1, 2]) for (const cid of all) await executeDraftByRef(t, ref(cid, touch));
  // Burst 3: ONE touch-3 draft, then the owner decides that batch
  // mid-stream — the production sequence that produced #634.
  await executeDraftByRef(t, ref(neither[0], 3));
  const mid = (await batchesOf(t)).find((b) => b.entity_ref === `gtm-send:${campaignId}:3` && b.status === 'pending');
  assert.ok(mid, 'a touch-3 batch opened');
  const midDone = await decideBatch(t, mid.id);
  assert.equal(midDone.result.body.sent, 0, 'the mid-stream batch sends nothing — no contact has an email address');
  // Burst 4: the remaining touch-3 drafts.
  for (const cid of all) { if (cid !== neither[0]) await executeDraftByRef(t, ref(cid, 3)); }

  const msgs = await messagesOf(t);
  const sms = msgs.filter((m) => m.channel === 'sms');
  const email = msgs.filter((m) => m.channel === 'email');
  assert.equal(msgs.length, 192, `expected 192 materialized messages, got ${msgs.length}`);
  assert.equal(sms.length, 0, `expected 0 SMS drafts — the channel is the campaign's, not the contact's — got ${sms.length} sms / ${email.length} email`);
  assert.equal(email.length, 192);
  const claims = await claimsOf(t);
  assert.equal(claims.length, 192);
  const unbatched = claims.filter((c) => !c.batch_approval_id);
  assert.equal(unbatched.length, 0, `expected every claim captured by a batch, got ${claims.length - unbatched.length} batched / ${unbatched.length} orphaned`);
  const batches = await batchesOf(t);
  const membership = membershipOf(batches);
  assert.equal(membership.size, 192, 'every message appears in a batch manifest');
  for (const [mid2, n] of membership) assert.equal(n, 1, `message ${mid2} appears in exactly one batch`);
  const byTouch = (touch) => batches.filter((b) => b.entity_ref === `gtm-send:${campaignId}:${touch}`);
  assert.deepEqual(byTouch(1).map((b) => b.payload.messages.length), [64], 'touch 1: one batch of 64');
  assert.deepEqual(byTouch(2).map((b) => b.payload.messages.length), [64], 'touch 2: one batch of 64');
  assert.deepEqual(byTouch(3).map((b) => b.payload.messages.length).sort((a, b) => a - b), [1, 63], 'touch 3: the mid-stream execution splits the batch, as #634/#637 did');
  assert.equal(sent.length, 0, 'nothing was sent anywhere in the pattern');
});

test('(h) idempotency under the pattern: drafter re-runs and fresh approvals never duplicate a message or a batch entry', async () => {
  const t = await tenant();
  await emailOn(t);
  const { S, campaignId, itemId } = await drafterCampaign(t);
  const cids = [
    await taggedContact(t, { name: 'Phone One', phone: '555-1000' }),
    await taggedContact(t, { name: 'Phone Two', phone: '555-1001' }),
    await taggedContact(t, { name: 'Ghost' }),
  ];
  const ref = (cid, touch) => `gtm-draft:${campaignId}:${cid}:${touch}`;
  const first = await draftRunner.runDrafter(S, { campaignId, itemId, confirm: true, actorId: t.userId });
  assert.equal(first.created, 9);
  // A re-run while the drafts are pending queues nothing new.
  const second = await draftRunner.runDrafter(S, { campaignId, itemId, confirm: true, actorId: t.userId });
  assert.equal(second.created, 0);
  assert.equal(second.skippedDone, 9);
  for (const cid of cids) for (const touch of [1, 2, 3]) await executeDraftByRef(t, ref(cid, touch));
  assert.equal((await messagesOf(t)).length, 9);
  assert.equal((await batchesOf(t)).length, 3, 'one batch per touch');
  // Executed drafts are no longer pending, so a re-run queues FRESH
  // approvals for the same entity_refs. Approving those must reuse
  // the claim: same message, same batch entry, no second batch.
  const third = await draftRunner.runDrafter(S, { campaignId, itemId, confirm: true, actorId: t.userId });
  assert.equal(third.created, 9);
  for (const cid of cids) for (const touch of [1, 2, 3]) await executeDraftByRef(t, ref(cid, touch));
  assert.equal((await messagesOf(t)).length, 9, 'no duplicate message');
  assert.equal((await claimsOf(t)).length, 9, 'no duplicate claim');
  const batchesFinal = await batchesOf(t);
  assert.equal(batchesFinal.length, 3, 'no second batch for an already-batched message');
  const membership = membershipOf(batchesFinal);
  assert.equal(membership.size, 9, 'every message is in a batch manifest');
  for (const [mid, n] of membership) assert.equal(n, 1, `message ${mid} in exactly one batch`);
  assert.equal(sent.length, 0);
});

test('(i) historical shape: the two no-data contacts still produce the #634-#637 batch split', async () => {
  const t = await tenant();
  await emailOn(t);
  const { S, campaignId, itemId } = await drafterCampaign(t);
  const a = await taggedContact(t, { name: 'Ghost A' });
  const b = await taggedContact(t, { name: 'Ghost B' });
  const run = await draftRunner.runDrafter(S, { campaignId, itemId, confirm: true, actorId: t.userId });
  assert.equal(run.created, 6);
  const ref = (cid, touch) => `gtm-draft:${campaignId}:${cid}:${touch}`;
  for (const touch of [1, 2]) for (const cid of [a, b]) await executeDraftByRef(t, ref(cid, touch));
  // Touch 3: A's draft executes and its batch is DECIDED before B's
  // touch-3 draft executes — the exact production sequence.
  await executeDraftByRef(t, ref(a, 3));
  const firstBatch = (await batchesOf(t)).find((x) => x.entity_ref === `gtm-send:${campaignId}:3`);
  const doneFirst = await decideBatch(t, firstBatch.id);
  assert.equal(doneFirst.result.body.sent, 0);
  await executeDraftByRef(t, ref(b, 3));
  const batches = await batchesOf(t);
  const byTouch = (touch) => batches.filter((x) => x.entity_ref === `gtm-send:${campaignId}:${touch}`);
  assert.deepEqual(byTouch(1).map((x) => x.payload.messages.length), [2], 'touch 1: one batch of 2');
  assert.deepEqual(byTouch(2).map((x) => x.payload.messages.length), [2], 'touch 2: one batch of 2');
  assert.deepEqual(byTouch(3).map((x) => x.payload.messages.length).sort((x, y) => x - y), [1, 1],
    'touch 3: an executed batch is never re-opened for its own member; the later draft opens a fresh batch — #634 then #637');
  assert.equal((await messagesOf(t)).length, 6);
  assert.equal(sent.length, 0);
});
