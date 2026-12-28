// Brain Vault Sync — persisted conflict inbox (G-17, BRAIN_VAULT_SYNC,
// default off; needs HARNESS_BRAIN): a push conflict is persisted with the
// pushed body, listed, and resolved keep-device (new version, body applied)
// or keep-server (no version change); a server that moved again re-conflicts.
// Run with its own database:
// TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_g17
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.BRAIN_VAULT_SYNC = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-g17';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const BRAIN_DOCS = await import('../src/harness/brain/documents.js');
const SYNC = await import('../src/harness/brain/vault-sync.js');
const CONFLICTS = await import('../src/harness/brain/vault-conflicts.js');
const P = await import('../src/harness/policy.js');
const { renderBrainPage } = await import('../src/ros/harness-brain-plugin.js');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `g17-${seq}@example.com`, password: 'longenough123', workspaceName: `G17 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const pa = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Project A', `g17-a-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectA: Number(pa.insertId), workspace, user };
}
const keyAuth = async (t) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'g17 test', scopes: ['read', 'run', 'write'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: ['read', 'run', 'write'], apiKeyId: k.id, apiKey: row };
};
const PRICE = '# TPO pricing 2026\nTPO $6.20/SF all-in.\n';
function pushFileFor(doc, body, base = doc?.content_hash ?? null) {
  const fm = ['---', `id: ${doc.id}`, `slug: ${JSON.stringify(doc.slug)}`, `title: ${JSON.stringify(doc.title)}`, `collection: ${JSON.stringify(doc.collection)}`, `version: ${doc.version}`, `content_hash: ${JSON.stringify(base)}`, 'updated_at: null', '---', ''].join('\n');
  return { path: `${doc.collection}/${doc.slug}.md`, content: fm + body, base_content_hash: base };
}
async function makeConflict(t) {
  const d1 = await BRAIN_DOCS.createDocument(t.workspaceId, { projectId: t.projectA, collection: 'procedures', slug: 'tpo-pricing', title: 'TPO pricing 2026', bodyMd: PRICE });
  const origBase = d1.content_hash;
  await BRAIN_DOCS.updateDocument(t.workspaceId, d1.id, { bodyMd: PRICE.replace('6.20', '7.00') });
  const deviceEdit = PRICE.replace('6.20', '6.50');
  const cand = pushFileFor(d1, deviceEdit, origBase);
  const auth = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA, action: 'push', run: true, confirm: true, files: [cand] } });
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 400));
  assert.equal(res.body.conflicts.length, 1);
  return { d1, deviceEdit, auth, res };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('push conflict is persisted with the pushed body and listed in the inbox', async () => {
  const t = await tenant();
  const { d1, deviceEdit } = await makeConflict(t);
  const open = await CONFLICTS.listConflicts(t.workspaceId, { projectId: t.projectA });
  assert.equal(open.length, 1, 'the tool push persisted exactly one conflict');
  assert.equal(open[0].document_id, d1.id);
  assert.equal(open[0].reason, 'server_changed');
  assert.equal(open[0].pushed_body_md, deviceEdit, 'pushed body preserved verbatim');
  assert.equal(open[0].pushed_content_hash, sha(deviceEdit));
  assert.equal(open[0].server_content_hash, sha(PRICE.replace('6.20', '7.00')));
  assert.equal(await CONFLICTS.countOpenConflicts(t.workspaceId, { projectId: t.projectA }), 1);
  // Direct-module push does not persist by itself (the handler owns recording).
  const direct = await SYNC.pushDocuments(t.workspaceId, { projectId: t.projectA, files: [pushFileFor(await BRAIN_DOCS.getDocument(t.workspaceId, { id: d1.id }), 'x\n', 'stale')] });
  assert.equal(direct.conflicts.length, 1);
  assert.equal(await CONFLICTS.countOpenConflicts(t.workspaceId, { projectId: t.projectA }), 1);
});

test('tool conflicts action lists; resolve keep-device applies body as new version', async () => {
  const t = await tenant();
  const { d1, deviceEdit, auth } = await makeConflict(t);
  const list = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA, action: 'conflicts' } });
  assert.equal(list.status, 200, JSON.stringify(list.body).slice(0, 300));
  assert.equal(list.body.conflicts.length, 1);
  const cid = list.body.conflicts[0].id;
  const beforeDoc = await BRAIN_DOCS.getDocument(t.workspaceId, { id: d1.id });
  const res = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA, action: 'resolve-conflict', run: true, confirm: true, conflict_id: cid, resolution: 'keep_device' } });
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 400));
  assert.equal(res.body.resolved, true);
  const afterDoc = await BRAIN_DOCS.getDocument(t.workspaceId, { id: d1.id });
  assert.equal(afterDoc.body_md, deviceEdit);
  assert.equal(afterDoc.version, beforeDoc.version + 1, 'exactly one new version');
  assert.equal(await CONFLICTS.countOpenConflicts(t.workspaceId, { projectId: t.projectA }), 0);
  const row = await CONFLICTS.getConflict(t.workspaceId, cid, { projectId: t.projectA });
  assert.equal(row.status, 'resolved'); assert.equal(row.resolution, 'keep_device');
});

test('resolve keep-server closes the row and changes no version', async () => {
  const t = await tenant();
  const { d1 } = await makeConflict(t);
  const [row] = await CONFLICTS.listConflicts(t.workspaceId, { projectId: t.projectA });
  const vBefore = (await BRAIN_DOCS.getDocument(t.workspaceId, { id: d1.id })).version;
  const out = await CONFLICTS.resolveConflict(t.workspaceId, row.id, { projectId: t.projectA, resolution: 'keep_server', resolvedBy: 'owner' });
  assert.equal(out.resolved, true);
  assert.equal((await BRAIN_DOCS.getDocument(t.workspaceId, { id: d1.id })).version, vBefore);
  assert.match((await BRAIN_DOCS.getDocument(t.workspaceId, { id: d1.id })).body_md, /7\.00/);
});

test('keep-device re-conflicts when the server moved again after filing', async () => {
  const t = await tenant();
  const { d1 } = await makeConflict(t);
  const [row] = await CONFLICTS.listConflicts(t.workspaceId, { projectId: t.projectA });
  await BRAIN_DOCS.updateDocument(t.workspaceId, d1.id, { bodyMd: PRICE.replace('6.20', '8.00') });
  const out = await CONFLICTS.resolveConflict(t.workspaceId, row.id, { projectId: t.projectA, resolution: 'keep_device', resolvedBy: 'owner' });
  assert.equal(out.resolved, false); assert.equal(out.re_conflict, true);
  const still = await CONFLICTS.getConflict(t.workspaceId, row.id, { projectId: t.projectA });
  assert.equal(still.status, 'open');
  assert.equal(still.server_content_hash, sha(PRICE.replace('6.20', '8.00')), 'server hash refreshed');
  assert.match((await BRAIN_DOCS.getDocument(t.workspaceId, { id: d1.id })).body_md, /8\.00/, 'server copy untouched');
});

test('cross-workspace isolation: a foreign workspace sees and resolves nothing', async () => {
  const t = await tenant();
  await makeConflict(t);
  const other = await tenant();
  assert.equal((await CONFLICTS.listConflicts(other.workspaceId, { projectId: other.projectA })).length, 0);
  const [row] = await CONFLICTS.listConflicts(t.workspaceId, { projectId: t.projectA });
  assert.equal(await CONFLICTS.resolveConflict(other.workspaceId, row.id, { projectId: other.projectA, resolution: 'keep_server' }), null);
  assert.equal(await CONFLICTS.countOpenConflicts(t.workspaceId, { projectId: t.projectA }), 1);
});

test('policy + page: resolve-conflict is Tier 2, conflicts Tier 1; brain page renders the vault section only with vault data', () => {
  assert.equal(P.classifyCall({ tool: 'harness/brain-vault', action: 'resolve-conflict', run: true, args: {} }).tier, 2);
  assert.equal(P.classifyCall({ tool: 'harness/brain-vault', action: 'conflicts', run: true, args: {} }).tier, 1);
  const html = renderBrainPage({ projectId: 1, base: '/harness/brain', vaultSync: { file_count: 2, vault_hash: 'abcdef1234567890', conflicts: [{ id: 7, path: 'procedures/x.md', reason: 'server_changed', document_id: 3 }] } });
  assert.match(html, /Vault Sync/); assert.match(html, /Keep device/); assert.match(html, /Keep server/); assert.match(html, /abcdef123456/);
  const plain = renderBrainPage({ projectId: 1, base: '/harness/brain' });
  assert.ok(!plain.includes('Vault Sync'), 'no vault section while the flag is off / no vault data');
});
