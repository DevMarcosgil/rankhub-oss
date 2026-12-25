// Brain Vault Sync phase 2 (BRAIN_VAULT_SYNC, default off; needs HARNESS_BRAIN):
// the device side of the vault — a local .md copy a device holds and reads
// OFFLINE — plus two-way sync on src/harness/brain/vault-sync.js:
//   * delta pull: the server transfers only the files whose hash moved
//     since the device's known manifest (action=sync);
//   * push: device edits land as new document versions (action=push,
//     Tier 2), but a push whose base the server has moved past is a
//     CONFLICT — surfaced, never silently overwritten.
// Run with its own database:
// TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_bv2
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.BRAIN_VAULT_SYNC = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-bv2';
const VAULT_TMP = mkdtempSync(path.join(tmpdir(), 'brain-vault2-test-'));
process.env.BRAIN_VAULT_DIR = VAULT_TMP;

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const BRAIN_DOCS = await import('../src/harness/brain/documents.js');
const VAULT = await import('../src/harness/brain/vault.js');
const SYNC = await import('../src/harness/brain/vault-sync.js');
const P = await import('../src/harness/policy.js');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `bv2-${seq}@example.com`, password: 'longenough123', workspaceName: `BV2 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const pa = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Project A', `bv2-a-${seq}.example`]);
  const pb = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Project B', `bv2-b-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectA: Number(pa.insertId), projectB: Number(pb.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'bv2 test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row };
};

const PRICE = '# TPO pricing 2026\nTPO $6.20/SF all-in, fanfold and ISO included.\n';
const NOTES = 'Field notes: probe every seam, store rolls flat.\n';

async function seed(t) {
  const d1 = await BRAIN_DOCS.createDocument(t.workspaceId, { projectId: t.projectA, collection: 'procedures', slug: 'tpo-pricing', title: 'TPO pricing 2026', bodyMd: PRICE });
  const d2 = await BRAIN_DOCS.createDocument(t.workspaceId, { projectId: t.projectA, title: 'Field notes', bodyMd: NOTES });
  return { d1, d2 };
}
const deviceDir = () => mkdtempSync(path.join(tmpdir(), 'brain-device-'));

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- device store: offline read ----------------

test('device store: a pulled vault reads fully offline from its local copy', async () => {
  const t = await tenant();
  const { d1 } = await seed(t);
  const { manifest, files } = await VAULT.buildVault(t.workspaceId, { projectId: t.projectA });
  const dir = deviceDir();
  await SYNC.writeDeviceVault(dir, { manifest, files });
  // The local copy is self-describing: manifest + verbatim files on disk.
  const local = await SYNC.readDeviceManifest(dir);
  assert.equal(local.vault_hash, manifest.vault_hash);
  const listed = await SYNC.listDeviceDocuments(dir);
  assert.equal(listed.length, 2);
  const doc = await SYNC.readDeviceDocument(dir, 'procedures/tpo-pricing.md');
  assert.equal(doc.meta.id, d1.id);
  assert.equal(doc.meta.title, 'TPO pricing 2026');
  assert.equal(doc.body_md, PRICE, 'offline read returns the verbatim body from disk');
  assert.equal(doc.sha256, sha(doc.content), 'the device can verify its own copy');
  // The server moves on; the device copy still reads what it holds (it IS a snapshot).
  await BRAIN_DOCS.updateDocument(t.workspaceId, d1.id, { bodyMd: PRICE.replace('6.20', '9.99') });
  const again = await SYNC.readDeviceDocument(dir, 'procedures/tpo-pricing.md');
  assert.equal(again.body_md, PRICE, 'offline read serves the local copy, not the server');
});

// ---------------- delta pull planning (pure) ----------------

test('planDeltaPull: only changed hashes transfer; new files arrive, vanished files delete', async () => {
  const t = await tenant();
  const { d1, d2 } = await seed(t);
  const first = await VAULT.buildVault(t.workspaceId, { projectId: t.projectA });
  // Server: d1 changes, d2 is archived (leaves the vault).
  await BRAIN_DOCS.updateDocument(t.workspaceId, d1.id, { bodyMd: PRICE.replace('6.20', '6.75') });
  await BRAIN_DOCS.setDocumentStatus(t.workspaceId, d2.id, 'archived');
  const second = await VAULT.buildVault(t.workspaceId, { projectId: t.projectA });
  const plan = SYNC.planDeltaPull(second.manifest, first.manifest);
  const transferPaths = plan.transfer.map((f) => f.path);
  assert.deepEqual(transferPaths, ['procedures/tpo-pricing.md'], 'exactly the changed file transfers');
  assert.equal(plan.unchanged.length, 0, 'nothing else is counted unchanged — one changed, one deleted');
  assert.deepEqual(plan.deleted, [first.manifest.files.find((f) => f.document_id === d2.id).path], 'the archived doc is a deletion');
  // A device that also edited the changed file locally gets a conflict, not an overwrite.
  const local = { 'procedures/tpo-pricing.md': 'f'.repeat(64) };
  const conflicted = SYNC.planDeltaPull(second.manifest, first.manifest, local);
  assert.equal(conflicted.transfer.length, 0, 'a both-sides-changed file never transfers over the local edit');
  assert.equal(conflicted.conflicts.length, 1);
  assert.equal(conflicted.conflicts[0].path, 'procedures/tpo-pricing.md');
  assert.equal(conflicted.conflicts[0].reason, 'both_changed');
});

test('applyDeltaToDevice: the device copy converges to the new manifest', async () => {
  const t = await tenant();
  const { d1, d2 } = await seed(t);
  const first = await VAULT.buildVault(t.workspaceId, { projectId: t.projectA });
  const dir = deviceDir();
  await SYNC.writeDeviceVault(dir, first);
  await BRAIN_DOCS.updateDocument(t.workspaceId, d1.id, { bodyMd: PRICE.replace('6.20', '6.75') });
  await BRAIN_DOCS.setDocumentStatus(t.workspaceId, d2.id, 'archived');
  const delta = await SYNC.deltaPull(t.workspaceId, { projectId: t.projectA, known: first.manifest.files });
  assert.equal(delta.files.length, 1, 'server delta carries only the changed file body');
  assert.equal(delta.files[0].path, 'procedures/tpo-pricing.md');
  assert.equal(delta.deleted.length, 1, 'the archived doc is a deletion');
  assert.equal(delta.unchanged_count, 0);
  const res = await SYNC.applyDeltaToDevice(dir, delta);
  assert.equal(res.written, 1);
  assert.equal(res.removed, 1);
  const doc = await SYNC.readDeviceDocument(dir, 'procedures/tpo-pricing.md');
  assert.match(doc.body_md, /6\.75/, 'device now holds the new body');
  assert.ok(!existsSync(path.join(dir, 'knowledge', `doc-${d2.id}.md`)), 'deleted file is gone from the device');
  const local = await SYNC.readDeviceManifest(dir);
  assert.equal(local.vault_hash, delta.manifest.vault_hash, 'device manifest converges to the server manifest');
});

// ---------------- delta pull through the tool ----------------

test('tool sync: returns only the files whose hash moved since the device manifest', async () => {
  const t = await tenant();
  const { d1 } = await seed(t);
  const auth = await keyAuth(t);
  const first = await VAULT.buildVault(t.workspaceId, { projectId: t.projectA });
  await BRAIN_DOCS.updateDocument(t.workspaceId, d1.id, { bodyMd: PRICE.replace('6.20', '6.75') });
  const res = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA, action: 'sync', known: first.manifest.files } });
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
  assert.equal(res.body.files.length, 1, 'one changed file transfers, not the whole vault');
  assert.equal(res.body.files[0].path, 'procedures/tpo-pricing.md');
  assert.match(res.body.files[0].content, /6\.75/);
  assert.equal(res.body.unchanged_count, 1);
  assert.equal(res.body.manifest.file_count, 2, 'the full new manifest still rides along (it is the cheap index)');
  // A device already at the current manifest transfers nothing.
  const caught = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA, action: 'sync', known: res.body.manifest.files } });
  assert.equal(caught.body.files.length, 0);
  assert.equal(caught.body.unchanged_count, 2);
});

// ---------------- push ----------------

function pushFileFor(doc, body, { id = doc?.id ?? null, base = doc?.content_hash ?? null } = {}) {
  const fm = [
    '---',
    `id: ${id == null ? 'null' : id}`,
    `slug: ${doc?.slug ? JSON.stringify(doc.slug) : 'null'}`,
    `title: ${JSON.stringify(doc?.title ?? 'Device doc')}`,
    `collection: ${JSON.stringify(doc?.collection || 'knowledge')}`,
    `version: ${doc?.version ?? 1}`,
    `content_hash: ${JSON.stringify(base ?? sha(body))}`,
    'updated_at: null',
    '---',
    '',
  ].join('\n');
  return { path: `${doc?.collection || 'knowledge'}/${doc?.slug || 'device-doc'}.md`, content: fm + body, base_content_hash: base };
}

test('push: a brand-new device document lands in the Brain', async () => {
  const t = await tenant();
  await seed(t);
  const body = 'Device checklist: photograph every penetration before tear-off.\n';
  const cand = {
    path: 'knowledge/device-checklist.md',
    content: ['---', 'id: null', 'slug: "device-checklist"', 'title: "Device checklist"', 'collection: "knowledge"', 'version: 1', `content_hash: "${sha(body)}"`, 'updated_at: null', '---', ''].join('\n') + body,
    base_content_hash: null,
  };
  const out = await SYNC.pushDocuments(t.workspaceId, { projectId: t.projectA, files: [cand] });
  assert.equal(out.conflicts.length, 0, JSON.stringify(out));
  assert.equal(out.applied.length, 1);
  const created = await BRAIN_DOCS.getDocument(t.workspaceId, { slug: 'device-checklist', projectId: t.projectA });
  assert.ok(created, 'the pushed doc exists in the Brain');
  assert.equal(created.body_md, body);
  assert.equal(out.applied[0].document_id, created.id);
  assert.equal(out.applied[0].content_hash, sha(body));
});

test('push: a device edit fast-forwards as a new version when its base is current', async () => {
  const t = await tenant();
  const { d1 } = await seed(t);
  const edited = PRICE.replace('6.20', '6.50');
  const out = await SYNC.pushDocuments(t.workspaceId, { projectId: t.projectA, files: [pushFileFor(d1, edited)] });
  assert.equal(out.conflicts.length, 0, JSON.stringify(out));
  assert.equal(out.applied.length, 1);
  assert.equal(out.applied[0].version, 2, 'the push is a revision, not a second document');
  const after = await BRAIN_DOCS.getDocument(t.workspaceId, { id: d1.id });
  assert.equal(after.body_md, edited);
  assert.equal(after.version, 2);
  // Pushing the same body again is a no-op, not another version.
  const again = await SYNC.pushDocuments(t.workspaceId, { projectId: t.projectA, files: [pushFileFor(after, edited, { base: after.content_hash })] });
  assert.equal(again.applied.length, 0);
  assert.equal(again.unchanged.length, 1);
  assert.equal((await BRAIN_DOCS.getDocument(t.workspaceId, { id: d1.id })).version, 2);
});

test('push: both sides changed -> conflict surfaced, server copy untouched', async () => {
  const t = await tenant();
  const { d1 } = await seed(t);
  // Server moves first (someone else's edit lands).
  const serverEdit = PRICE.replace('6.20', '7.00');
  await BRAIN_DOCS.updateDocument(t.workspaceId, d1.id, { bodyMd: serverEdit });
  // The device pushes its own edit based on the ORIGINAL hash.
  const deviceEdit = PRICE.replace('6.20', '6.50');
  const out = await SYNC.pushDocuments(t.workspaceId, { projectId: t.projectA, files: [pushFileFor(d1, deviceEdit)] });
  assert.equal(out.applied.length, 0, 'a stale-base push never applies');
  assert.equal(out.conflicts.length, 1);
  assert.equal(out.conflicts[0].reason, 'server_changed');
  assert.equal(out.conflicts[0].document_id, d1.id);
  assert.equal(out.conflicts[0].server.content_hash, sha(serverEdit), 'the conflict names what the server holds');
  assert.equal(out.conflicts[0].pushed_content_hash, sha(deviceEdit), 'and what the device tried to push');
  const after = await BRAIN_DOCS.getDocument(t.workspaceId, { id: d1.id });
  assert.equal(after.body_md, serverEdit, 'the server copy is NOT overwritten');
  assert.equal(after.version, 2, 'no phantom version was created');
});

test('push: an id from another project or workspace resolves to nothing (conflict, no write)', async () => {
  const t = await tenant();
  const { dB } = await (async () => {
    const d = await BRAIN_DOCS.createDocument(t.workspaceId, { projectId: t.projectB, collection: 'procedures', slug: 'b-only', title: 'B only', bodyMd: 'B ONLY\n' });
    return { dB: d };
  })();
  const cand = pushFileFor(dB, 'HIJACKED\n');
  cand.path = 'procedures/b-only.md';
  const out = await SYNC.pushDocuments(t.workspaceId, { projectId: t.projectA, files: [cand] });
  assert.equal(out.applied.length, 0);
  assert.equal(out.conflicts.length, 1);
  assert.equal(out.conflicts[0].reason, 'target_not_current');
  const after = await BRAIN_DOCS.getDocument(t.workspaceId, { id: dB.id });
  assert.equal(after.body_md, 'B ONLY\n', 'the other project document is untouched');
  // A foreign workspace id is equally invisible.
  const other = await tenant();
  const out2 = await SYNC.pushDocuments(other.workspaceId, { projectId: other.projectA, files: [cand] });
  assert.equal(out2.applied.length, 0);
  assert.equal(out2.conflicts.length, 1);
});

test('tool push: executes as a bounded mutation and returns the per-file verdicts', async () => {
  const t = await tenant();
  const { d1 } = await seed(t);
  const auth = await keyAuth(t);
  const edited = PRICE.replace('6.20', '6.50');
  const res = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA, action: 'push', run: true, confirm: true, files: [pushFileFor(d1, edited)] } });
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 400));
  assert.equal(res.body.applied.length, 1, JSON.stringify(res.body).slice(0, 400));
  assert.equal((await BRAIN_DOCS.getDocument(t.workspaceId, { id: d1.id })).body_md, edited);
});

test('policy: push is a Tier 2 bounded mutation; sync stays read-class Tier 1', () => {
  const push = P.classifyCall({ tool: 'harness/brain-vault', action: 'push', run: true, args: {} });
  assert.equal(push.tier, 2);
  assert.equal(push.classified_by, 'brain-vault');
  const sync = P.classifyCall({ tool: 'harness/brain-vault', action: 'sync', run: true, args: {} });
  assert.equal(sync.tier, 1);
  assert.equal(sync.classified_by, 'brain-vault');
  const pull = P.classifyCall({ tool: 'harness/brain-vault', action: 'pull', run: true, args: {} });
  assert.equal(pull.tier, 1, 'phase 1 classification is unchanged');
});
