// Brain Vault Sync phase 1 (BRAIN_VAULT_SYNC, default off; needs HARNESS_BRAIN):
// the .md vault writer (Brain body_md -> per-project .md files + hash manifest),
// the materialized on-disk vault, and the harness/brain-vault pull endpoints
// (manifest / pull / materialize) — read-class, key-scoped to the call's own
// project, rate-limited like the Starter Brain Report.
// Run with its own database:
// TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_bv
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.BRAIN_VAULT_SYNC = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-bv';
const VAULT_TMP = mkdtempSync(path.join(tmpdir(), 'brain-vault-test-'));
process.env.BRAIN_VAULT_DIR = VAULT_TMP;

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const { config } = await import('../src/config.js');
const BRAIN_DOCS = await import('../src/harness/brain/documents.js');
const VAULT = await import('../src/harness/brain/vault.js');
const P = await import('../src/harness/policy.js');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `bv-${seq}@example.com`, password: 'longenough123', workspaceName: `BV Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const pa = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Project A', `bv-a-${seq}.example`]);
  const pb = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Project B', `bv-b-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectA: Number(pa.insertId), projectB: Number(pb.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'bv test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row };
};

const PRICE = '# TPO pricing 2026\nTPO $6.20/SF all-in, fanfold and ISO included.\n';
const NOTES = 'Field notes: probe every seam, store rolls flat.\n';
const SECRET = 'deploy keys\nAKIAIOSFODNN7EXAMPLE\n';

async function seed(t) {
  const d1 = await BRAIN_DOCS.createDocument(t.workspaceId, { projectId: t.projectA, collection: 'procedures', slug: 'tpo-pricing', title: 'TPO pricing 2026', bodyMd: PRICE });
  const d2 = await BRAIN_DOCS.createDocument(t.workspaceId, { projectId: t.projectA, title: 'Field notes', bodyMd: NOTES });
  const dB = await BRAIN_DOCS.createDocument(t.workspaceId, { projectId: t.projectB, collection: 'procedures', slug: 'tpo-pricing', title: 'B pricing — do not leak', bodyMd: 'B ONLY BODY\n' });
  return { d1, d2, dB };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag wiring: config carries BRAIN_VAULT_SYNC on', () => {
  assert.equal(config.brainVaultSync, true);
});

test('writer: deterministic .md files with front matter + verbatim body', async () => {
  const t = await tenant();
  const { d1, d2 } = await seed(t);
  const { manifest, files } = await VAULT.buildVault(t.workspaceId, { projectId: t.projectA });
  assert.equal(manifest.workspace_id, t.workspaceId);
  assert.equal(manifest.project_id, t.projectA);
  assert.equal(manifest.file_count, 2);
  const paths = files.map((f) => f.path);
  assert.deepEqual(paths, [...paths].sort(), 'files sorted by path');
  const f1 = files.find((f) => f.document_id === d1.id);
  assert.equal(f1.path, 'procedures/tpo-pricing.md');
  assert.ok(f1.content.startsWith('---\n'), 'front matter opens the file');
  assert.match(f1.content, new RegExp(`content_hash: "${d1.content_hash}"`));
  assert.ok(f1.content.endsWith(PRICE), 'body_md lands verbatim at the end of the file');
  const f2 = files.find((f) => f.document_id === d2.id);
  assert.match(f2.path, new RegExp(`^knowledge/doc-${d2.id}\\.md$`), 'slugless doc falls back to doc-<id> under its collection');
  // Determinism: same brain contents -> identical manifest hash.
  const again = await VAULT.buildVault(t.workspaceId, { projectId: t.projectA });
  assert.equal(again.manifest.vault_hash, manifest.vault_hash);
});

test('manifest: every hash recomputes from the file bytes; a body change moves the hash', async () => {
  const t = await tenant();
  const { d1 } = await seed(t);
  const { manifest, files } = await VAULT.buildVault(t.workspaceId, { projectId: t.projectA });
  for (const entry of manifest.files) {
    const file = files.find((f) => f.path === entry.path);
    assert.equal(entry.sha256, sha(file.content), `${entry.path} sha256 is the hash of its content`);
    assert.equal(entry.bytes, Buffer.byteLength(file.content));
  }
  const lines = manifest.files.map((e) => `${e.path}:${e.sha256}`).join('\n');
  assert.equal(manifest.vault_hash, sha(lines), 'vault_hash is the hash of the sorted path:sha lines');
  const entry1 = manifest.files.find((e) => e.document_id === d1.id);
  assert.equal(entry1.content_hash, sha(PRICE), 'content_hash is the stored body hash');
  await BRAIN_DOCS.updateDocument(t.workspaceId, d1.id, { bodyMd: PRICE.replace('6.20', '6.75') });
  const next = await VAULT.buildVault(t.workspaceId, { projectId: t.projectA });
  assert.notEqual(next.manifest.vault_hash, manifest.vault_hash);
  assert.notEqual(next.manifest.files.find((e) => e.document_id === d1.id).sha256, entry1.sha256);
});

test('writer: only current documents ship — archived and quarantined never leave', async () => {
  const t = await tenant();
  const { d2 } = await seed(t);
  await BRAIN_DOCS.createDocument(t.workspaceId, { projectId: t.projectA, title: 'Credential dump', bodyMd: SECRET, status: 'quarantined' });
  await BRAIN_DOCS.setDocumentStatus(t.workspaceId, d2.id, 'archived');
  const { manifest, files } = await VAULT.buildVault(t.workspaceId, { projectId: t.projectA });
  assert.equal(manifest.file_count, 1);
  assert.ok(!files.some((f) => f.content.includes('AKIAIOSFODNN7EXAMPLE')), 'quarantined body is not in the vault');
  assert.ok(!files.some((f) => f.document_id === d2.id), 'archived doc is not in the vault');
});

test('materialize: files + manifest.json land on disk; a removed doc disappears on re-materialize', async () => {
  const t = await tenant();
  const { d1, d2 } = await seed(t);
  const root = mkdtempSync(path.join(tmpdir(), 'brain-vault-mat-'));
  const { dir, manifest } = await VAULT.materializeVault(t.workspaceId, { projectId: t.projectA, rootDir: root });
  const f1Path = path.join(dir, 'procedures', 'tpo-pricing.md');
  assert.ok(existsSync(f1Path));
  const { files } = await VAULT.buildVault(t.workspaceId, { projectId: t.projectA });
  assert.equal(readFileSync(f1Path, 'utf8'), files.find((f) => f.document_id === d1.id).content);
  const onDisk = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.equal(onDisk.vault_hash, manifest.vault_hash);
  await BRAIN_DOCS.setDocumentStatus(t.workspaceId, d2.id, 'archived');
  await VAULT.materializeVault(t.workspaceId, { projectId: t.projectA, rootDir: root });
  assert.ok(!existsSync(path.join(dir, 'knowledge', `doc-${d2.id}.md`)), 'stale file removed when its doc leaves the current set');
});

test('tool manifest + pull: key pulls ONLY its own project vault', async () => {
  const t = await tenant();
  await seed(t);
  const auth = await keyAuth(t);
  const m = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA } });
  assert.equal(m.status, 200);
  assert.equal(m.body.manifest.project_id, t.projectA);
  assert.equal(m.body.manifest.file_count, 2);
  assert.equal(m.body.files, undefined, 'manifest action carries no file bodies');
  const p = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA, action: 'pull' } });
  assert.equal(p.status, 200);
  assert.equal(p.body.files.length, 2);
  const joined = p.body.files.map((f) => f.content).join('\n');
  assert.ok(joined.includes('TPO $6.20/SF'), 'own project body present');
  assert.ok(!joined.includes('B ONLY BODY'), 'sibling project body never crosses over');
  // The same key naming project B gets B's vault and only B's.
  const pB = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectB, action: 'pull' } });
  assert.equal(pB.status, 200);
  assert.equal(pB.body.files.length, 1);
  assert.ok(pB.body.files[0].content.includes('B ONLY BODY'));
});

test('tool scoping: another workspace key cannot address this project at all', async () => {
  const t = await tenant();
  await seed(t);
  const other = await tenant();
  const otherAuth = await keyAuth(other);
  const res = await runTool({ auth: otherAuth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA, action: 'pull' } });
  assert.equal(res.status, 404, 'a foreign project id does not resolve in the other workspace');
  const empty = await VAULT.buildVault(other.workspaceId, { projectId: t.projectA });
  assert.equal(empty.manifest.file_count, 0, 'store layer is workspace-scoped even when called directly');
});

test('tool materialize: writes the vault under the configured root and returns the manifest', async () => {
  const t = await tenant();
  await seed(t);
  const auth = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA, action: 'materialize', run: true } });
  assert.equal(res.status, 200);
  assert.equal(res.body.manifest.file_count, 2);
  assert.ok(existsSync(path.join(VAULT_TMP, String(t.workspaceId), String(t.projectA), 'procedures', 'tpo-pricing.md')));
});

test('rate limit: pull is capped per workspace (Starter Brain Report precedent)', async () => {
  const t = await tenant();
  await seed(t);
  const auth = await keyAuth(t);
  for (let i = 0; i < VAULT.BRAIN_VAULT_PULL_DAILY_LIMIT; i++) {
    const r = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA, action: 'pull' } });
    assert.equal(r.status, 200, `pull ${i + 1} within the limit`);
  }
  const over = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args: { project: t.projectA, action: 'pull' } });
  // The pull is refused and carries no files. The refusal is shaped like every
  // handler refusal on a read call (state error + code + statusCode in the
  // body); the dispatcher only promotes it to the HTTP status under the
  // strict runtime, the same treatment brain-ingest's read refusals get.
  assert.equal(over.body.state, 'error');
  assert.equal(over.body.code, 'rate_limited');
  assert.equal(over.body.statusCode, 429);
  assert.equal(over.body.files, undefined);
});

test('policy: brain-vault is read-class Tier 1, never the Tier 3 brain-sync treatment', () => {
  const c = P.classifyCall({ tool: 'harness/brain-vault', action: 'pull', run: true, args: {} });
  assert.equal(c.tier, 1);
  assert.equal(c.classified_by, 'brain-vault');
  const read = P.classifyCall({ tool: 'harness/brain-vault', action: 'manifest', run: false, args: {} });
  assert.equal(read.tier, 0);
});
