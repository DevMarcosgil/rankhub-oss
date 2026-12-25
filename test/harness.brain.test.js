// Harness Wave 6 — The Brain (HARNESS_BRAIN): knowledge ingestion & retrieval on the
// Wave 5 Brain substrate (brain_documents/brain_chunks, migration 843), generalised by
// migration 844 (brain_sources, brain_ingest_jobs, brain_collisions). Sources +
// connectors, the async ingest pipeline (manifest → screening/quarantine → extraction
// → dedupe → chunk → summarise → index → collision detection), provenance-carrying
// retrieval, plan quotas, snapshot-by-default with scheduled-sync opt-in, consent
// revocation, the constitution-seeding proposal flow, and the /learn flow (document +
// video contract). The engine is a copy of the Zettle model inside RankHub — a test
// below asserts no Brain code path references Marcos's Zettle instance or vault.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w6
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w6';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const BRAIN_DOCS = await import('../src/harness/brain/documents.js');
const SOURCES = await import('../src/harness/brain/sources.js');
const CONN = await import('../src/harness/brain/connectors.js');
const INGEST = await import('../src/harness/brain/ingest.js');
const SEARCH = await import('../src/harness/brain/search.js');
const LEARN = await import('../src/harness/brain/learn.js');
const CONSTP = await import('../src/harness/brain/constitution-proposal.js');
const SOPS = await import('../src/harness/sops.js');
const P = await import('../src/harness/policy.js');
const W = await import('../src/harness/worklog.js');
const { getConstitution } = await import('../src/harness/constitution.js');
const { assembleBrief } = await import('../src/harness/brief.js');
const PLUGIN = await import('../src/ros/harness-brain-plugin.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w6-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W6 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w6-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w6 test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const ownerOf = (t) => ({ user_id: t.userId, kind: 'session' });

const PRICE_V1 = 'TPO pricing 2026\nTPO $6.20/SF all-in, fanfold and ISO included.\nShingle $650/SQ Timberline HDZ.\n';
const PRICE_V2 = 'TPO pricing 2026\nTPO $6.75/SF all-in, fanfold and ISO included.\nShingle $650/SQ Timberline HDZ.\n';
const GUIDE = '# Membrane guide\n\nWeld every seam at 1000 degrees and probe each one.\nStore rolls flat, off the ground, under cover.\n';
const SECRET = 'deploy keys\nAKIAIOSFODNN7EXAMPLE\naws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n';

function driveFixture(t, files) {
  const adapter = CONN.createFixtureAdapter(files);
  CONN.registerAdapter(`fixture-${t.workspaceId}`, adapter);
  return adapter;
}
async function driveSource(t, adapter, { mode = 'snapshot', type = null } = {}) {
  return SOURCES.connectSource(t.workspaceId, {
    projectId: t.projectId, type: type || `fixture-${t.workspaceId}`, name: 'Fixture Drive',
    scope: { folders: ['/'] }, mode, consentBy: ownerOf(t),
  });
}
async function ingestNow(t, source, opts = {}) {
  const job = await INGEST.startIngest(t.workspaceId, { projectId: t.projectId, sourceId: source.id, actor: ownerOf(t), ...opts });
  await INGEST.runIngest(t.workspaceId, job.id);
  return INGEST.getIngestJob(t.workspaceId, job.id);
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- sources + connectors ----------------

test('connecting a source records owner consent, encrypts any credential, and lists scoped to the workspace', async () => {
  const t = await tenant();
  const other = await tenant();
  const src = await SOURCES.connectSource(t.workspaceId, {
    projectId: t.projectId, type: 'google_drive', name: 'Owner Drive', scope: { folders: ['/Jobs'] },
    mode: 'snapshot', consentBy: ownerOf(t), credential: { refresh_token: 'rt-secret-value' },
  });
  assert.equal(src.status, 'active');
  assert.equal(src.mode, 'snapshot');
  assert.ok(src.consent?.granted_by?.user_id === t.userId && src.consent?.granted_at, 'consent records who and when');
  const row = await one('SELECT * FROM brain_sources WHERE id = ?', [src.id]);
  assert.ok(row.credential_cipher && !String(row.credential_cipher).includes('rt-secret-value'), 'the credential is stored encrypted, never in plain text');
  assert.equal((await SOURCES.readSourceCredential(t.workspaceId, src.id))?.refresh_token, 'rt-secret-value', 'the owner-side read decrypts it back');
  assert.equal((await SOURCES.listSources(t.workspaceId, { projectId: t.projectId })).length, 1);
  assert.equal((await SOURCES.listSources(other.workspaceId, { projectId: other.projectId })).length, 0, 'sources are tenant-scoped');
  assert.equal(await SOURCES.getSource(other.workspaceId, src.id), null, 'a source id from another workspace does not resolve');
});

test('revoking a source disables its connector immediately and applies the owner-chosen copy rule', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [{ external_id: 'f1', title: 'Guide', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: GUIDE }]);
  const keep = await driveSource(t, adapter);
  await ingestNow(t, keep);
  assert.equal((await SEARCH.searchBrain(t.workspaceId, { projectId: t.projectId, query: 'Weld every seam' })).length >= 1, true);
  await SOURCES.revokeSource(t.workspaceId, keep.id, { by: ownerOf(t) });
  const after = await SOURCES.getSource(t.workspaceId, keep.id);
  assert.equal(after.status, 'revoked');
  await assert.rejects(() => INGEST.startIngest(t.workspaceId, { projectId: t.projectId, sourceId: keep.id, actor: ownerOf(t) }),
    (e) => e.code === 'source_revoked', 'a revoked source cannot ingest — the connector is off');
  assert.ok((await SEARCH.searchBrain(t.workspaceId, { projectId: t.projectId, query: 'Weld every seam' })).length >= 1,
    'default retain: the knowledge copy stays (the owner chose the rule at connect time)');

  const t2 = await tenant();
  const adapter2 = driveFixture(t2, [{ external_id: 'f1', title: 'Guide', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: GUIDE }]);
  const purge = await SOURCES.connectSource(t2.workspaceId, {
    projectId: t2.projectId, type: `fixture-${t2.workspaceId}`, name: 'Purge Drive', scope: {}, mode: 'snapshot',
    onRevoke: 'purge', consentBy: ownerOf(t2),
  });
  await ingestNow(t2, purge);
  await SOURCES.revokeSource(t2.workspaceId, purge.id, { by: ownerOf(t2) });
  assert.equal((await SEARCH.searchBrain(t2.workspaceId, { projectId: t2.projectId, query: 'Weld every seam' })).length, 0,
    'purge: revoking stops the copies being served');
});

// ---------------- the ingest pipeline ----------------

test('a Drive-fixture ingest produces documents, chunks, summaries, a manifest, and ONE job-level work-log entry with totals and no content', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [
    { external_id: 'prices-2026', title: 'TPO pricing 2026', collection: 'prices', modified_at: '2026-02-01T00:00:00Z', text: PRICE_V1 },
    { external_id: 'guide-1', title: 'Membrane guide', collection: 'knowledge', modified_at: '2026-01-15T00:00:00Z', text: GUIDE },
  ]);
  const src = await driveSource(t, adapter);
  const manifest = await INGEST.buildManifest(t.workspaceId, src.id, { projectId: t.projectId });
  assert.equal(manifest.totals.files, 2);
  assert.ok(manifest.totals.bytes > 0 && manifest.totals.est_tokens > 0 && manifest.totals.est_cost_usd >= 0, 'the manifest estimates size + cost before anything runs');
  assert.ok(manifest.quota && manifest.quota.max_documents > 0, 'the manifest carries the plan quota');

  const job = await ingestNow(t, src);
  assert.equal(job.status, 'done');
  assert.equal(job.counts.ingested, 2);
  assert.equal(job.counts.failed, 0);
  assert.ok(job.indexed_tokens > 0);

  const docs = await BRAIN_DOCS.listDocuments(t.workspaceId, { projectId: t.projectId, status: null, limit: 50 });
  assert.equal(docs.length, 2);
  const price = docs.find((d) => d.external_id === 'prices-2026');
  assert.equal(price.collection, 'prices');
  assert.ok(price.summary && price.summary.length > 0, 'documents are summarised');
  assert.equal(price.provenance.source_type, src.type);
  assert.equal(price.provenance.external_id, 'prices-2026');
  assert.ok((await BRAIN_DOCS.getChunks(t.workspaceId, price.id)).length >= 1, 'documents are chunked');

  const entries = (await W.listEntries(t.workspaceId, { projectId: t.projectId, limit: 100 })).filter((e) => e.tool === 'harness/brain-ingest');
  assert.equal(entries.length, 1, 'exactly one work-log entry for the whole ingest job — never one per chunk');
  const entry = entries[0];
  assert.equal(entry.result_state.ingest_job_id, job.id);
  assert.equal(entry.result_state.totals.ingested, 2);
  assert.deepEqual(entry.result_state.document_ids.slice().sort(), docs.map((d) => d.id).sort());
  const logged = JSON.stringify(entry);
  assert.ok(!logged.includes('Weld every seam') && !logged.includes('fanfold'), 'no ingested content is copied into the work log');
});

test('re-ingest dedupes by external id + hash and versions a changed file instead of duplicating it', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [{ external_id: 'prices-2026', title: 'TPO pricing 2026', collection: 'prices', modified_at: '2026-02-01T00:00:00Z', text: PRICE_V1 }]);
  const src = await driveSource(t, adapter, { mode: 'scheduled_sync' });
  const first = await ingestNow(t, src);
  assert.equal(first.counts.ingested, 1);
  const again = await ingestNow(t, src);
  assert.equal(again.counts.skipped, 1, 'unchanged file is deduped');
  assert.equal(again.counts.ingested, 0);
  adapter.store[0] = { ...adapter.store[0], text: PRICE_V2, modified_at: '2026-03-01T00:00:00Z' };
  const changed = await ingestNow(t, src);
  assert.equal(changed.counts.ingested, 1, 'a changed file re-ingests');
  const docs = await BRAIN_DOCS.listDocuments(t.workspaceId, { projectId: t.projectId, status: null, limit: 50 });
  assert.equal(docs.length, 1, 'still one document — versioned, not duplicated');
  assert.equal(docs[0].version, 2);
  const full = await BRAIN_DOCS.getDocument(t.workspaceId, { id: docs[0].id });
  assert.ok(full.body_md.includes('6.75'), 'the new version carries the new content');
});

test('a credential-looking file is quarantined and never searchable', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [
    { external_id: 'keys-1', title: 'aws-keys.txt', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: SECRET },
    { external_id: 'guide-1', title: 'Membrane guide', collection: 'knowledge', modified_at: '2026-01-15T00:00:00Z', text: GUIDE },
  ]);
  const src = await driveSource(t, adapter);
  const job = await ingestNow(t, src);
  assert.equal(job.counts.quarantined, 1);
  assert.equal(job.counts.ingested, 1);
  const docs = await BRAIN_DOCS.listDocuments(t.workspaceId, { projectId: t.projectId, status: null, limit: 50 });
  const quarantined = docs.find((d) => d.external_id === 'keys-1');
  assert.equal(quarantined.status, 'quarantined');
  assert.equal((await BRAIN_DOCS.getChunks(t.workspaceId, quarantined.id)).length, 0, 'a quarantined file is not indexed');
  assert.equal((await SEARCH.searchBrain(t.workspaceId, { projectId: t.projectId, query: 'AKIAIOSFODNN7EXAMPLE' })).length, 0, 'quarantined content is unsearchable');
  assert.equal((await SEARCH.searchBrain(t.workspaceId, { projectId: t.projectId, query: 'aws_secret_access_key' })).length, 0);
});

test('snapshot mode ignores later source changes; scheduled sync picks them up; a source deletion stops the document being served as current', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [{ external_id: 'prices-2026', title: 'TPO pricing 2026', collection: 'prices', modified_at: '2026-02-01T00:00:00Z', text: PRICE_V1 }]);
  const snap = await driveSource(t, adapter, { mode: 'snapshot' });
  await ingestNow(t, snap);
  adapter.store[0] = { ...adapter.store[0], text: PRICE_V2, modified_at: '2026-03-01T00:00:00Z' };
  const snapAgain = await ingestNow(t, snap);
  assert.equal(snapAgain.counts.ingested, 0, 'snapshot: a later source change is not picked up');
  let doc = (await BRAIN_DOCS.listDocuments(t.workspaceId, { projectId: t.projectId, status: null }))[0];
  assert.equal(doc.version, 1);

  await SOURCES.updateSourceMode(t.workspaceId, snap.id, 'scheduled_sync', { by: ownerOf(t) });
  const synced = await ingestNow(t, snap);
  assert.equal(synced.counts.ingested, 1, 'scheduled sync picks the change up');
  doc = (await BRAIN_DOCS.listDocuments(t.workspaceId, { projectId: t.projectId, status: null }))[0];
  assert.equal(doc.version, 2);

  adapter.store.length = 0; // the file is deleted at the source
  await ingestNow(t, snap);
  doc = (await BRAIN_DOCS.listDocuments(t.workspaceId, { projectId: t.projectId, status: null }))[0];
  assert.notEqual(doc.status, 'current', 'a deleted source file stops being served as current at the next refresh');
  assert.equal((await SEARCH.searchBrain(t.workspaceId, { projectId: t.projectId, query: 'TPO pricing' })).length, 0, 'and it leaves retrieval');
});

test('quota exhaustion pauses the ingest in a resumable state; raising the quota lets it finish', async () => {
  const t = await tenant();
  const files = [1, 2, 3].map((n) => ({
    external_id: `doc-${n}`, title: `Doc ${n}`, collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z',
    text: `# Doc ${n}\n\n${'Substantial body copy about roofing practice and procedure. '.repeat(6)}`,
  }));
  const adapter = driveFixture(t, files);
  const src = await driveSource(t, adapter);
  await SOURCES.saveBrainSettings(t.workspaceId, { max_indexed_tokens: 200 }, { userId: t.userId });
  const job = await INGEST.startIngest(t.workspaceId, { projectId: t.projectId, sourceId: src.id, actor: ownerOf(t) });
  await INGEST.runIngest(t.workspaceId, job.id);
  const paused = await INGEST.getIngestJob(t.workspaceId, job.id);
  assert.equal(paused.status, 'paused', 'the job pauses instead of blowing the quota');
  assert.ok(paused.state && paused.state.next_index >= 1, 'the pause records where to resume');
  await SOURCES.saveBrainSettings(t.workspaceId, { max_indexed_tokens: 100000 }, { userId: t.userId });
  await INGEST.resumeIngest(t.workspaceId, job.id, { actor: ownerOf(t) });
  const done = await INGEST.getIngestJob(t.workspaceId, job.id);
  assert.equal(done.status, 'done');
  assert.equal(done.counts.ingested, 3);
});

test('the ingest queue handler returns done:true and startIngest dedupes its queue row', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [{ external_id: 'guide-1', title: 'Membrane guide', collection: 'knowledge', modified_at: '2026-01-15T00:00:00Z', text: GUIDE }]);
  const src = await driveSource(t, adapter);
  const job = await INGEST.startIngest(t.workspaceId, { projectId: t.projectId, sourceId: src.id, actor: ownerOf(t) });
  const rows = await q("SELECT * FROM jobs WHERE type = 'harness_brain_ingest' AND workspace_id = ?", [t.workspaceId]);
  assert.equal(rows.length, 1, 'one queue row for the ingest job');
  const out = await INGEST.brainIngestJobHandler({ payload: { ingest_job_id: job.id, projectId: t.projectId }, workspace_id: t.workspaceId });
  assert.equal(out.done, true, 'the handler completes — the checkpoint poison-loop lesson');
  assert.equal((await INGEST.getIngestJob(t.workspaceId, job.id)).status, 'done');
});

// ---------------- retrieval ----------------

test('retrieval is tenant-isolated (including by direct document id) and every chunk carries provenance', async () => {
  const a = await tenant();
  const b = await tenant();
  const adapter = driveFixture(a, [{ external_id: 'guide-1', title: 'Membrane guide', collection: 'knowledge', modified_at: '2026-01-15T00:00:00Z', text: GUIDE }]);
  const src = await driveSource(a, adapter);
  await ingestNow(a, src);
  const doc = (await BRAIN_DOCS.listDocuments(a.workspaceId, { projectId: a.projectId, status: null }))[0];

  const hits = await SEARCH.searchBrain(a.workspaceId, { projectId: a.projectId, query: 'Weld every seam' });
  assert.ok(hits.length >= 1);
  const hit = hits[0];
  assert.equal(hit.document_id, doc.id);
  assert.equal(hit.provenance.source_type, src.type);
  assert.equal(hit.provenance.external_id, 'guide-1');
  assert.ok(hit.provenance.source_date, 'provenance carries the source date');
  assert.ok('locator' in hit.provenance, 'provenance carries a locator');

  assert.equal((await SEARCH.searchBrain(b.workspaceId, { projectId: b.projectId, query: 'Weld every seam' })).length, 0, 'workspace B search never returns A chunks');
  assert.equal(await SEARCH.getBrainDocument(b.workspaceId, { projectId: b.projectId, id: doc.id }), null, 'direct id access across tenants resolves to nothing');
  const got = await SEARCH.getBrainDocument(a.workspaceId, { projectId: a.projectId, id: doc.id });
  assert.ok(got && got.chunks.length >= 1 && got.provenance.external_id === 'guide-1');

  const viaTool = await runTool({ ...(await keyAuth(b)), toolkit: 'harness', slug: 'brain-search', args: { project: b.projectId, query: 'Weld every seam' } });
  assert.equal(viaTool.status, 200);
  assert.equal(viaTool.body.results.length, 0, 'the tool path is isolated too');
  const viaToolA = await runTool({ ...(await keyAuth(a)), toolkit: 'harness', slug: 'brain-search', args: { project: a.projectId, query: 'Weld every seam' } });
  assert.ok(viaToolA.body.results.length >= 1 && viaToolA.body.results[0].provenance.external_id === 'guide-1');
});

test('conflicting documents surface as a collision; pinning the authoritative one supersedes the other', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [
    { external_id: 'prices-a', title: 'TPO pricing 2026', collection: 'prices', modified_at: '2026-02-01T00:00:00Z', text: PRICE_V1 },
    { external_id: 'prices-b', title: 'TPO pricing 2026', collection: 'prices', modified_at: '2026-02-20T00:00:00Z', text: PRICE_V2 },
  ]);
  const src = await driveSource(t, adapter);
  await ingestNow(t, src);
  const collisions = await SEARCH.listCollisions(t.workspaceId, { projectId: t.projectId, status: 'open' });
  assert.equal(collisions.length, 1, 'two disagreeing price sheets are a collision, not a silent coin flip');
  const docs = await BRAIN_DOCS.listDocuments(t.workspaceId, { projectId: t.projectId, status: null });
  const authoritative = docs.find((d) => d.external_id === 'prices-b');
  const pinned = await SEARCH.pinDocument(t.workspaceId, authoritative.id, { by: ownerOf(t) });
  assert.equal(pinned.pinned, true);
  const other = docs.find((d) => d.external_id === 'prices-a');
  assert.equal((await BRAIN_DOCS.getDocument(t.workspaceId, { id: other.id })).status, 'superseded');
  assert.equal((await SEARCH.listCollisions(t.workspaceId, { projectId: t.projectId, status: 'open' })).length, 0, 'pinning resolves the collision');
  const hits = await SEARCH.searchBrain(t.workspaceId, { projectId: t.projectId, query: 'TPO' });
  assert.ok(hits.length >= 1 && hits[0].document_id === authoritative.id, 'the pinned document ranks first');
});

// ---------------- constitution seeding + /learn ----------------

test('a Brain price sheet produces a constitution proposal that is not live until the owner confirms', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [{ external_id: 'prices-2026', title: 'TPO pricing 2026', collection: 'prices', modified_at: '2026-02-01T00:00:00Z', text: PRICE_V1 }]);
  const src = await driveSource(t, adapter);
  await ingestNow(t, src);
  const doc = (await BRAIN_DOCS.listDocuments(t.workspaceId, { projectId: t.projectId, status: null }))[0];
  const beforeCon = await getConstitution(t.workspaceId, t.projectId);
  const { approval } = await CONSTP.proposeConstitutionFromDocument(t.workspaceId, t.projectId, doc.id, { requester: ownerOf(t) });
  assert.ok(approval && approval.status === 'pending');
  const midCon = await getConstitution(t.workspaceId, t.projectId);
  assert.equal(midCon.version, beforeCon.version, 'the proposal changed nothing live');
  assert.ok(!JSON.stringify(midCon.record.price_anchors).includes('6.20'), 'the price sheet values are not in the live constitution yet');
  await P.executeApproval(t.workspaceId, approval.id, { projectId: t.projectId, reviewHash: approval.review_hash, auth: { user: t.user, workspace: t.workspace, kind: 'session' } });
  const afterCon = await getConstitution(t.workspaceId, t.projectId);
  assert.ok(afterCon.record.price_anchors.some((a) => a.label === 'TPO' && a.amount_cents === 620), 'owner confirmation makes the seeded anchors live ($6.20/SF → 620 cents in the constitution\u2019s own anchor shape)');
});

test('/learn over an ingested document files a draft procedure in the approval queue with provenance — and no live SOP', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [{ external_id: 'guide-1', title: 'Membrane guide', collection: 'knowledge', modified_at: '2026-01-15T00:00:00Z', text: GUIDE }]);
  const src = await driveSource(t, adapter);
  await ingestNow(t, src);
  const doc = (await BRAIN_DOCS.listDocuments(t.workspaceId, { projectId: t.projectId, status: null }))[0];
  const { approval } = await LEARN.learnFromDocument(t.workspaceId, t.projectId, doc.id, { requester: ownerOf(t) });
  assert.ok(approval && approval.status === 'pending');
  assert.equal(approval.tool, 'harness/sop-propose');
  assert.ok(JSON.stringify(approval.facts).includes('guide-1'), 'the proposal carries the source provenance');
  assert.equal((await SOPS.listSops(t.workspaceId, t.projectId)).length, 0, 'nothing from /learn is live before owner approval');
});

test('/learn over a video compiles the draft from the transcript with timestamp-range citations (fixture media contract)', async () => {
  const t = await tenant();
  LEARN.registerMediaAdapter(LEARN.createFixtureMediaAdapter([
    { start: '00:00', end: '04:12', text: 'Lay the ISO board and stagger the joints.' },
    { start: '04:12', end: '04:40', text: 'Weld the seam, then probe it while it is warm.' },
  ]));
  const { approval } = await LEARN.learnFromVideo(t.workspaceId, t.projectId, { title: 'TPO install training video', video_ref: 'upload://tpo-training.mp4' }, { requester: ownerOf(t) });
  assert.ok(approval && approval.status === 'pending');
  const blob = JSON.stringify(approval.payload) + JSON.stringify(approval.facts);
  assert.ok(blob.includes('04:12') && blob.includes('04:40'), 'the draft cites the timestamp range its step came from');
  assert.ok(blob.includes('Weld the seam'), 'the draft is compiled from the transcript');
  assert.equal((await SOPS.listSops(t.workspaceId, t.projectId)).length, 0, 'a video draft is not live either');
});

test('/learn video without a media pipeline fails honestly instead of inventing a transcript', async () => {
  const t = await tenant();
  LEARN.registerMediaAdapter(null);
  await assert.rejects(
    () => LEARN.learnFromVideo(t.workspaceId, t.projectId, { title: 'Any video', video_ref: 'upload://x.mp4' }, { requester: ownerOf(t) }),
    (e) => e.code === 'media_pipeline_unavailable');
});

// ---------------- brief + surfaces + the Zettle rule ----------------

test('the brief Brain section reports the connected Brain (counts, pinned, conflicts) instead of not_connected', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [
    { external_id: 'prices-a', title: 'TPO pricing 2026', collection: 'prices', modified_at: '2026-02-01T00:00:00Z', text: PRICE_V1 },
    { external_id: 'prices-b', title: 'TPO pricing 2026', collection: 'prices', modified_at: '2026-02-20T00:00:00Z', text: PRICE_V2 },
  ]);
  const src = await driveSource(t, adapter);
  await ingestNow(t, src);
  const brief = await assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: {} });
  assert.equal(brief.brain.status, 'connected');
  assert.ok(brief.brain.collections.prices >= 2, 'collection counts are pointers, not content');
  assert.equal(brief.brain.open_conflicts, 1);
  assert.ok(!JSON.stringify(brief.brain).includes('fanfold'), 'the brief Brain section carries titles/pointers only');
});

test('both shells render the Brain screens (sources, documents, collisions, usage)', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [{ external_id: 'guide-1', title: 'Membrane guide', collection: 'knowledge', modified_at: '2026-01-15T00:00:00Z', text: GUIDE }]);
  const src = await driveSource(t, adapter);
  await ingestNow(t, src);
  const status = await SEARCH.brainStatus(t.workspaceId, { projectId: t.projectId });
  const ros = PLUGIN.renderBrainPage({ status, sources: await SOURCES.listSources(t.workspaceId, { projectId: t.projectId }), projectId: t.projectId, base: '/ros/settings/brain' });
  assert.ok(ros.includes('Membrane guide') && ros.includes('Fixture Drive') && ros.includes('Usage'), 'ROS screen shows sources + documents + usage');
  const classic = PLUGIN.renderBrainPage({ status, sources: await SOURCES.listSources(t.workspaceId, { projectId: t.projectId }), projectId: t.projectId, base: '/harness/brain' });
  assert.ok(classic.includes('Membrane guide'), 'the Classic renderer renders the same data');
});

test('no Brain code path references Marcos\u2019s Zettle instance, endpoints, or vault', async () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'harness', 'brain');
  const files = readdirSync(dir).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 5, 'the Brain module exists');
  for (const f of files) {
    const text = readFileSync(path.join(dir, f), 'utf8');
    assert.ok(!/zettle|polymath/i.test(text), `${f} must not reference the personal second-brain system`);
    assert.ok(!/srv1916371|hstgr\.cloud/i.test(text), `${f} must not reference the personal VPS`);
  }
});

// ---------------- dispatch-level ingest confirm (Dec 19 regression) ----------------
// Dispatch flattens args through toQuery: boolean confirm:true arrives at the
// handler as the string '1' (in body AND query). brainIngestTool used to accept
// only true / 'true', so EVERY API/MCP ingest run refused 422 confirm_required
// even after the owner approved it (live work-log entry: policy allow under an
// approval, tool returned 422). The queue/escalation contract is unchanged:
// no envelope -> Tier 3 queue; the handler runs only under the approval.
test('dispatch: brain-ingest run with confirm=true queues Tier 3, executes under its approval, and creates the ingest job', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [{ external_id: 'guide-1', title: 'Membrane guide', collection: 'knowledge', modified_at: '2026-01-15T00:00:00Z', text: GUIDE }]);
  const src = await driveSource(t, adapter);
  const { auth } = await keyAuth(t);
  const queued = await runTool({ auth, toolkit: 'harness', slug: 'brain-ingest',
    args: { project: t.projectId, run: true, confirm: true, action: 'run', params: { source_id: src.id } } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body).slice(0, 300));
  assert.ok(queued.body.approval_id, 'no envelope -> the run queues as a Tier 3 approval');
  assert.equal(await one('SELECT COUNT(*) AS n FROM brain_ingest_jobs WHERE workspace_id=?', [t.workspaceId]).then((r) => Number(r.n)), 0,
    'nothing ingests before the approval executes');
  const { result } = await P.executeApproval(t.workspaceId, queued.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  assert.equal(result.body.state, 'ok', JSON.stringify(result.body).slice(0, 300));
  assert.ok(result.body.job?.id, 'the executed run returns the ingest job');
  const row = await one('SELECT * FROM brain_ingest_jobs WHERE id=?', [result.body.job.id]);
  assert.ok(row && Number(row.source_id) === Number(src.id), 'the ingest job row exists for the source');
  const finished = await INGEST.runIngest(t.workspaceId, row.id).then(() => INGEST.getIngestJob(t.workspaceId, row.id));
  assert.equal(finished.status, 'done', 'the created job runs to completion');
  const hit = await SEARCH.searchBrain(t.workspaceId, { projectId: t.projectId, query: 'Weld every seam' });
  assert.ok(hit.results?.length || hit.length, 'the ingested guide is searchable after the dispatch-driven run');
});

test('dispatch: brain-ingest run WITHOUT confirm still refuses 422 confirm_required at execution and creates no job', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [{ external_id: 'guide-1', title: 'Membrane guide', collection: 'knowledge', modified_at: '2026-01-15T00:00:00Z', text: GUIDE }]);
  const src = await driveSource(t, adapter);
  const { auth } = await keyAuth(t);
  const queued = await runTool({ auth, toolkit: 'harness', slug: 'brain-ingest',
    args: { project: t.projectId, run: true, action: 'run', params: { source_id: src.id } } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body).slice(0, 300));
  await assert.rejects(
    () => P.executeApproval(t.workspaceId, queued.body.approval_id, {
      decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
      auth: { user: t.user, workspace: t.workspace, kind: 'session' },
    }),
    (e) => e.code === 'execution_failed', 'executing an unconfirmed run fails — the handler refused it');
  const approval = await P.getApproval(t.workspaceId, queued.body.approval_id);
  assert.equal(approval.status, 'failed');
  assert.equal(await one('SELECT COUNT(*) AS n FROM brain_ingest_jobs WHERE workspace_id=?', [t.workspaceId]).then((r) => Number(r.n)), 0,
    'no ingest job was created without confirm');
  const refused = await q("SELECT response_json FROM harness_work_log WHERE workspace_id=? AND tool='harness/brain-ingest'", [t.workspaceId]);
  assert.ok(JSON.stringify(refused).includes('422'), 'the work log records the 422 refusal');
});

// ---------------- ingest completion fix (Dec 19): over-cap skip, binary guard, resume wiring ----------------
// Production job #1 paused forever at a 94 MB .tar.gz part: the Drive adapter
// downloaded it whole, its ~23.6M-token estimate exceeded the workspace's entire
// 5M cap, and the quota brake paused BEFORE it — deterministically, on every
// resume. And resumeIngest had no caller: no tool action or route invoked it.

test('a single file whose own estimate exceeds the whole token cap is skipped with file_exceeds_token_cap and the run completes past it', async () => {
  const t = await tenant();
  const small = (n) => `# Note ${n}\n\n${'Field notes about a roof repair visit. '.repeat(5)}`;
  const adapter = driveFixture(t, [
    { external_id: 'small-1', title: 'Note 1', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: small(1) },
    { external_id: 'huge-1', title: 'Huge export', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: 'x'.repeat(8000) },
    { external_id: 'small-2', title: 'Note 2', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: small(2) },
  ]);
  const src = await driveSource(t, adapter);
  await SOURCES.saveBrainSettings(t.workspaceId, { max_indexed_tokens: 1000 }, { userId: t.userId });
  const job = await ingestNow(t, src);
  assert.equal(job.status, 'done', 'the run completes instead of pausing forever on the over-cap file');
  assert.equal(job.counts.ingested, 2);
  assert.equal(job.counts.skipped, 1);
  const note = (job.errors || []).find((e) => e.external_id === 'huge-1');
  assert.ok(note && note.error === 'file_exceeds_token_cap', 'the skip carries the file_exceeds_token_cap note');
});

test('a non-text binary is refused before download and counted skipped with a reason', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [
    { external_id: 'guide-1', title: 'Membrane guide', collection: 'knowledge', mime: 'text/plain', modified_at: '2026-01-15T00:00:00Z', text: GUIDE },
    { external_id: 'arch-1', title: 'grokbot-full.tar.gz.part00', collection: 'knowledge', mime: 'application/x-gzip', modified_at: '2026-01-01T00:00:00Z', text: 'binary garbage that is not text at all' },
  ]);
  const fetched = [];
  const origFetch = adapter.fetchFile.bind(adapter);
  adapter.fetchFile = async (s, id) => { fetched.push(String(id)); return origFetch(s, id); };
  const src = await driveSource(t, adapter);
  const job = await ingestNow(t, src);
  assert.equal(job.status, 'done');
  assert.equal(job.counts.ingested, 1);
  assert.equal(job.counts.skipped, 1);
  assert.ok(!fetched.includes('arch-1'), 'the binary was refused before any download');
  const note = (job.errors || []).find((e) => e.external_id === 'arch-1');
  assert.ok(note && note.error === 'binary_not_ingestable', 'the skip carries the binary reason');
});

test('dispatch: brain-ingest action=resume queues Tier 3 without an envelope, executes under its approval, and finishes a paused job', async () => {
  const t = await tenant();
  const files = [1, 2, 3].map((n) => ({
    external_id: `doc-${n}`, title: `Doc ${n}`, collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z',
    text: `# Doc ${n}\n\n${'Substantial body copy about roofing practice and procedure. '.repeat(6)}`,
  }));
  const adapter = driveFixture(t, files);
  const src = await driveSource(t, adapter);
  await SOURCES.saveBrainSettings(t.workspaceId, { max_indexed_tokens: 200 }, { userId: t.userId });
  const started = await INGEST.startIngest(t.workspaceId, { projectId: t.projectId, sourceId: src.id, actor: ownerOf(t) });
  await INGEST.runIngest(t.workspaceId, started.id);
  const paused = await INGEST.getIngestJob(t.workspaceId, started.id);
  assert.equal(paused.status, 'paused', 'genuine cumulative quota exhaustion still pauses');
  await SOURCES.saveBrainSettings(t.workspaceId, { max_indexed_tokens: 100000 }, { userId: t.userId });
  const { auth } = await keyAuth(t);
  const queued = await runTool({ auth, toolkit: 'harness', slug: 'brain-ingest',
    args: { project: t.projectId, run: true, confirm: true, action: 'resume', params: { job_id: started.id } } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body).slice(0, 300));
  assert.ok(queued.body.approval_id, 'resume without an envelope queues as a Tier 3 approval, same as run');
  assert.equal((await INGEST.getIngestJob(t.workspaceId, started.id)).status, 'paused', 'nothing resumes before the approval executes');
  const { result } = await P.executeApproval(t.workspaceId, queued.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  assert.equal(result.body.state, 'ok', JSON.stringify(result.body).slice(0, 300));
  const done = await INGEST.getIngestJob(t.workspaceId, started.id);
  assert.equal(done.status, 'done', 'the resumed job completes from its saved cursor');
  assert.equal(done.counts.ingested, 3);
  const srcAfter = await SOURCES.getSource(t.workspaceId, src.id);
  assert.ok(srcAfter.last_sync_at, 'completion marks the source synced');
  const entries = (await W.listEntries(t.workspaceId, { projectId: t.projectId, limit: 100 }))
    .filter((e) => e.tool === 'harness/brain-ingest' && e.result_state?.ingest_job_id === started.id);
  assert.equal(entries.length, 1, 'completion writes the one job-level work-log entry');
});
