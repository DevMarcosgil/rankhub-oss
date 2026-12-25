// Harness Wave 5 — SOPs on the Brain document substrate (HARNESS_SOPS) + the shift-review
// distillation routine. SOPs are Brain documents in the `procedures` collection (Agent
// Skills-shaped: name/description metadata, Markdown body, bundled references), disclosed
// progressively — list + brief carry metadata only, sop-get loads the body and counts the
// load. An AI-drafted SOP or revision NEVER goes live on the AI's own write: it files a
// proposal in the Wave 3 approval queue and only the owner's approval publishes it.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_w5_sops
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_DELEGATE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w5';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const BRAIN = await import('../src/harness/brain/documents.js');
const SOPS = await import('../src/harness/sops.js');
const P = await import('../src/harness/policy.js');
const W = await import('../src/harness/worklog.js');
const MEM = await import('../src/harness/memory.js');
const SR = await import('../src/harness/shift-review.js');
const { assembleBrief } = await import('../src/harness/brief.js');
const PLUGIN = await import('../src/ros/harness-sops-plugin.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w5s-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W5S Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w5s-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w5s test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
const V = { verified: ['test harness check'], not_checked: ['nothing else'] };

const DRAFT = {
  slug: 'tpo-install', title: 'TPO Install', description: 'How we install a TPO roof, start to finish.',
  body_md: '# TPO Install\n\n1. Tear off.\n2. Lay ISO board.\n3. Follow the membrane spec in [[spec]] before welding seams.\n',
  references: [
    { key: 'spec', title: 'Membrane spec', body_md: 'Weld at 1,000 degrees, probe every seam.' },
    { key: 'unused', title: 'Unused appendix', body_md: 'This reference is never pointed to.' },
  ],
};

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- the Brain substrate ----------------

test('an SOP is a Brain document in the procedures collection, chunked, with provenance', async () => {
  const t = await tenant();
  const doc = await SOPS.publishSop(t.workspaceId, t.projectId, DRAFT, { updatedBy: `user:${t.userId}`, via: 'owner' });
  assert.equal(doc.collection, 'procedures');
  assert.equal(doc.slug, 'tpo-install');
  assert.equal(doc.status, 'current');
  assert.equal(doc.version, 1);
  assert.ok(doc.provenance && doc.provenance.via === 'owner', 'provenance is populated');
  const row = await one('SELECT * FROM brain_documents WHERE id = ?', [doc.id]);
  assert.equal(row.collection, 'procedures');
  assert.equal(Number(row.workspace_id), t.workspaceId);
  const chunks = await BRAIN.getChunks(t.workspaceId, doc.id);
  assert.ok(chunks.length >= 1, 'the body is stored as retrievable chunks');
  assert.ok(chunks.some((c) => c.text.includes('Lay ISO board')), 'chunk text carries the body');
  // The store is general, not SOP-only: a knowledge document rides the same tables.
  const k = await BRAIN.createDocument(t.workspaceId, { projectId: t.projectId, collection: 'knowledge', title: 'Price sheet', bodyMd: 'TPO $6.20/SF all-in.' });
  assert.equal(k.collection, 'knowledge');
  assert.ok((await BRAIN.getChunks(t.workspaceId, k.id)).length >= 1);
});

test('revising an SOP bumps its version, re-chunks, and keeps the load counter', async () => {
  const t = await tenant();
  const doc = await SOPS.publishSop(t.workspaceId, t.projectId, DRAFT, { updatedBy: `user:${t.userId}`, via: 'owner' });
  await SOPS.getSop(t.workspaceId, t.projectId, 'tpo-install');
  const v2 = await SOPS.publishSop(t.workspaceId, t.projectId, { ...DRAFT, body_md: '# TPO Install v2\n\nNew body only.' }, { updatedBy: `user:${t.userId}`, via: 'owner' });
  assert.equal(v2.id, doc.id);
  assert.equal(v2.version, 2);
  assert.equal(v2.load_count, 1, 'the load counter survives a revision');
  const chunks = await BRAIN.getChunks(t.workspaceId, doc.id);
  assert.ok(chunks.some((c) => c.text.includes('New body only')));
  assert.ok(!chunks.some((c) => c.text.includes('Lay ISO board')), 'old chunks are replaced');
});

// ---------------- progressive disclosure ----------------

test('sop-list and the brief expose metadata only — the body never appears', async () => {
  const t = await tenant();
  await SOPS.publishSop(t.workspaceId, t.projectId, DRAFT, { updatedBy: `user:${t.userId}`, via: 'owner' });
  const { auth } = await keyAuth(t);
  const list = await runTool({ auth, toolkit: 'harness', slug: 'sop-list', args: { project: t.projectId } });
  assert.equal(list.status, 200);
  assert.equal(list.body.sops.length, 1);
  assert.equal(list.body.sops[0].slug, 'tpo-install');
  assert.ok(!('body_md' in list.body.sops[0]), 'list items carry no body field');
  assert.ok(!JSON.stringify(list.body).includes('Lay ISO board'), 'the body text is nowhere in the list payload');
  const brief = await assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: {} });
  assert.equal(brief.sop_index.available, true);
  assert.equal(brief.sop_index.items.length, 1);
  assert.equal(brief.sop_index.items[0].title, 'TPO Install');
  assert.ok(!JSON.stringify(brief.sop_index).includes('Lay ISO board'), 'the brief advertises metadata only');
});

test('sop-get loads the body, increments the load counter, stamps last-used, and loads only pointed references', async () => {
  const t = await tenant();
  await SOPS.publishSop(t.workspaceId, t.projectId, DRAFT, { updatedBy: `user:${t.userId}`, via: 'owner' });
  const { auth } = await keyAuth(t);
  const got = await runTool({ auth, toolkit: 'harness', slug: 'sop-get', args: { project: t.projectId, slug: 'tpo-install' } });
  assert.equal(got.status, 200);
  assert.ok(got.body.sop.body_md.includes('Lay ISO board'));
  assert.equal(got.body.sop.load_count, 1);
  assert.ok(got.body.sop.last_used_at, 'last_used_at is stamped');
  assert.equal(got.body.references.length, 1, 'only the reference the body points to is loaded');
  assert.equal(got.body.references[0].key, 'spec');
  assert.ok(got.body.references[0].body_md.includes('probe every seam'));
  const again = await runTool({ auth, toolkit: 'harness', slug: 'sop-get', args: { project: t.projectId, slug: 'tpo-install' } });
  assert.equal(again.body.sop.load_count, 2, 'every load increments the counter');
});

// ---------------- the durable-write gate ----------------

test('an AI-drafted SOP queues as a proposal and is NOT live until the owner approves it', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'sop-propose', args: { project: t.projectId, run: true, action: 'propose', params: { ...DRAFT, references: DRAFT.references } } });
  assert.equal(res.status, 202, 'the gateway queues the durable write (Tier 3)');
  assert.equal(res.body.state, 'queued');
  const approvalId = res.body.approval_id;
  assert.ok(approvalId, 'an approval row was created');
  const listed = await runTool({ auth, toolkit: 'harness', slug: 'sop-list', args: { project: t.projectId } });
  assert.equal(listed.body.sops.length, 0, 'the draft is not live');
  const decided = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'approvals', args: { project: t.projectId, run: true, action: 'approve', params: { approval_id: approvalId, review_hash: (await P.getApproval(t.workspaceId, approvalId)).review_hash } } });
  assert.equal(decided.body.state, 'ok');
  const after = await runTool({ auth, toolkit: 'harness', slug: 'sop-list', args: { project: t.projectId } });
  assert.equal(after.body.sops.length, 1, 'owner approval publishes the SOP');
  assert.equal(after.body.sops[0].slug, 'tpo-install');
  const approval = await P.getApproval(t.workspaceId, approvalId);
  assert.equal(approval.status, 'executed');
});

test('a rejected proposal is discarded and never goes live; the module path queues the same way', async () => {
  const t = await tenant();
  const { auth, keyId } = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'sop-propose', args: { project: t.projectId, run: true, action: 'propose', params: { ...DRAFT, references: DRAFT.references } } });
  const rejected = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'approvals', args: { project: t.projectId, run: true, action: 'reject', params: { approval_id: res.body.approval_id, review_hash: (await P.getApproval(t.workspaceId, res.body.approval_id)).review_hash } } });
  assert.equal(rejected.body.state, 'ok');
  const listed = await runTool({ auth, toolkit: 'harness', slug: 'sop-list', args: { project: t.projectId } });
  assert.equal(listed.body.sops.length, 0, 'a rejected draft never publishes');
  // The module-level proposal path (what the handler falls back to when the gateway is off,
  // and what shift-review + delegation completions file through) queues identically.
  const approval = await SOPS.proposeSop(t.workspaceId, t.projectId, { ...DRAFT, slug: 'gutter-run' }, { requester: { api_key_id: keyId, kind: 'api-key' } });
  assert.equal(approval.status, 'pending');
  assert.equal(approval.tool, 'harness/sop-propose');
  assert.equal((await SOPS.listSops(t.workspaceId, t.projectId)).length, 0);
});

// ---------------- isolation ----------------

test('workspace isolation: another workspace cannot read, list, or load the SOP (404 discipline)', async () => {
  const a = await tenant();
  const b = await tenant();
  await SOPS.publishSop(a.workspaceId, a.projectId, DRAFT, { updatedBy: `user:${a.userId}`, via: 'owner' });
  assert.equal(await SOPS.getSop(b.workspaceId, b.projectId, 'tpo-install'), null);
  assert.equal((await SOPS.listSops(b.workspaceId, b.projectId)).length, 0);
  const { auth } = await keyAuth(b);
  const got = await runTool({ auth, toolkit: 'harness', slug: 'sop-get', args: { project: b.projectId, slug: 'tpo-install' } });
  assert.equal(got.body.statusCode, 404, "workspace B's read of A's SOP answers the record-level 404 (the harness read discipline)");
  assert.equal(got.body.state, 'empty');
  assert.ok(!got.body.sop, 'no SOP body leaks');
  const foreign = await runTool({ auth, toolkit: 'harness', slug: 'sop-get', args: { project: a.projectId, slug: 'tpo-install' } });
  assert.equal(foreign.status, 404, "a foreign project resolves 404 through dispatch");
  const briefB = await assembleBrief({ workspaceId: b.workspaceId, projectId: b.projectId, auth: {} });
  assert.equal(briefB.sop_index.items.length, 0, "A's SOP never leaks into B's brief");
  // Same workspace, different project: project-scoped too.
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other Biz', 'other.example']);
  assert.equal(await SOPS.getSop(a.workspaceId, Number(p2.insertId), 'tpo-install'), null, 'an SOP does not leak across projects either');
});

// ---------------- the curator lifecycle ----------------

test('stale and archive thresholds surface curation proposals; nothing ever auto-archives', async () => {
  const t = await tenant();
  const doc = await SOPS.publishSop(t.workspaceId, t.projectId, DRAFT, { updatedBy: `user:${t.userId}`, via: 'owner' });
  assert.equal((await SOPS.curationProposals(t.workspaceId, t.projectId)).length, 0, 'a fresh SOP draws no proposal');
  await q('UPDATE brain_documents SET last_used_at = DATE_SUB(NOW(), INTERVAL 20 DAY) WHERE id = ?', [doc.id]);
  let props = await SOPS.curationProposals(t.workspaceId, t.projectId);
  assert.equal(props.length, 1);
  assert.equal(props[0].proposal, 'review', 'past the 14d stale threshold it surfaces for review');
  await q('UPDATE brain_documents SET last_used_at = DATE_SUB(NOW(), INTERVAL 40 DAY) WHERE id = ?', [doc.id]);
  props = await SOPS.curationProposals(t.workspaceId, t.projectId);
  assert.equal(props[0].proposal, 'archive', 'past the 30d threshold it surfaces as an archive proposal');
  const still = await BRAIN.getDocument(t.workspaceId, { id: doc.id });
  assert.equal(still.status, 'current', 'past every threshold it is STILL live — archiving is an owner tap, never automatic');
  assert.equal((await SOPS.listSops(t.workspaceId, t.projectId)).length, 1);
  // Owner-configurable thresholds: tighten stale to 7 days and a 10-day idle SOP surfaces.
  await SOPS.saveSopSettings(t.workspaceId, { stale_days: 7 }, { userId: t.userId });
  await q('UPDATE brain_documents SET last_used_at = DATE_SUB(NOW(), INTERVAL 10 DAY) WHERE id = ?', [doc.id]);
  props = await SOPS.curationProposals(t.workspaceId, t.projectId);
  assert.equal(props[0].proposal, 'review');
  // The owner's archive tap is the only thing that archives.
  await SOPS.archiveSop(t.workspaceId, t.projectId, 'tpo-install', { updatedBy: `user:${t.userId}` });
  assert.equal((await BRAIN.getDocument(t.workspaceId, { id: doc.id })).status, 'archived');
  assert.equal((await SOPS.listSops(t.workspaceId, t.projectId)).length, 0, 'archived SOPs leave the live list');
});

// ---------------- shift-review distillation ----------------

test('a shift-review run over fixture work-log entries files draft SOP proposals and nothing live', async () => {
  const t = await tenant();
  for (let i = 0; i < 3; i++) {
    await W.writeEntry({
      workspaceId: t.workspaceId, projectId: t.projectId, tool: 'field/board', actor: {}, request: {}, response: {},
      approver: { kind: 'auto' }, resultState: { state: 'written' }, state: 'written',
      summary: `Moved job 26-10${i} to Scheduled`, costUsd: 0, verified: V,
    });
  }
  await MEM.updateNote(t.workspaceId, t.projectId, { title: 'Board habits', body: 'Always photograph the deck before loading.' });
  const out = await SR.runShiftReview(t.workspaceId, { projectId: t.projectId });
  assert.ok(out.proposals.length >= 1, 'a repeated pattern distils into a proposal');
  const approval = await P.getApproval(t.workspaceId, out.proposals[0].approval_id);
  assert.equal(approval.status, 'pending');
  assert.equal(approval.tool, 'harness/sop-propose');
  assert.ok(JSON.stringify(approval.payload).includes('Board habits'), 'working notes are read into the draft');
  assert.equal((await SOPS.listSops(t.workspaceId, t.projectId)).length, 0, 'distillation files proposals — nothing goes live');
  const again = await SR.runShiftReview(t.workspaceId, { projectId: t.projectId });
  assert.equal(again.proposals.length, 0, 'a second run does not duplicate the pending proposal');
});

// ---------------- owner editor renderers (both shells share them) ----------------

test('the editor renderers show the binder, the curation proposals, and never leak a body into the list', async () => {
  const t = await tenant();
  const doc = await SOPS.publishSop(t.workspaceId, t.projectId, DRAFT, { updatedBy: `user:${t.userId}`, via: 'owner' });
  await q('UPDATE brain_documents SET last_used_at = DATE_SUB(NOW(), INTERVAL 20 DAY) WHERE id = ?', [doc.id]);
  const sops = await SOPS.listSops(t.workspaceId, t.projectId);
  const curation = await SOPS.curationProposals(t.workspaceId, t.projectId);
  const html = PLUGIN.renderSopList(sops, { curation, projectId: t.projectId });
  assert.ok(html.includes('TPO Install'));
  assert.ok(html.includes('curation'), 'the curation proposal is visible in the editor');
  assert.ok(!html.includes('Lay ISO board'), 'the list view carries no SOP body');
  const editor = PLUGIN.renderSopEditor({ sop: await BRAIN.getDocument(t.workspaceId, { id: doc.id }), projectId: t.projectId });
  assert.ok(editor.includes('Lay ISO board'), 'the editor itself edits the body');
});
