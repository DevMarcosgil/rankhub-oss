// Harness Wave 6 — Brain CONFORMANCE: every Brain read surface must agree with the
// ground-truth store (brain_documents / brain_chunks / brain_collisions) BY
// CONSTRUCTION, whatever project context the caller happens to be in. Born from the
// Dec 20, 2026 negative audit: the live status read for a non-Brain project said
// "empty / 0 documents / 0 conflicts" in the same payload whose usage block said
// 78 documents / 6,767,427 tokens; the open-conflict count saturated at exactly
// 100 (a list limit, not a count); the token cap (5,000,000) was exceeded by the
// actual indexed total (6,767,427) because the ingest brake did its arithmetic on
// whole-text estimates and job-record bookkeeping instead of stored tokens; and
// ingest job #1's tallies (39 ingested) disagree with the Brain itself (78 docs)
// because resumeIngest both enqueued AND ran the job, letting two runners save
// competing tallies. These tests pin the unified behaviour.
// Run with its own database: TEST_DATABASE_URL=<redacted>
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w6conf';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const BRAIN_DOCS = await import('../src/harness/brain/documents.js');
const SOURCES = await import('../src/harness/brain/sources.js');
const CONN = await import('../src/harness/brain/connectors.js');
const INGEST = await import('../src/harness/brain/ingest.js');
const SEARCH = await import('../src/harness/brain/search.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w6conf-${seq}@example.com`, password: 'longenough123', workspaceName: `W6 Conf ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brain Project', `w6conf-${seq}.example`]);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Other Project', `w6conf-b-${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId), otherProjectId: Number(p2.insertId) };
}
const ownerOf = (t) => ({ user_id: t.userId, kind: 'session' });
function driveFixture(t, files) {
  const adapter = CONN.createFixtureAdapter(files);
  CONN.registerAdapter(`fixture-${t.workspaceId}`, adapter);
  return adapter;
}
async function driveSource(t, adapter) {
  return SOURCES.connectSource(t.workspaceId, {
    projectId: t.projectId, type: `fixture-${t.workspaceId}`, name: 'Fixture Drive',
    scope: { folders: ['/'] }, mode: 'snapshot', consentBy: ownerOf(t),
  });
}
async function ingestNow(t, source) {
  const job = await INGEST.startIngest(t.workspaceId, { projectId: t.projectId, sourceId: source.id, actor: ownerOf(t) });
  await INGEST.runIngest(t.workspaceId, job.id);
  return INGEST.getIngestJob(t.workspaceId, job.id);
}
const storedTokens = async (ws) => {
  const r = await one(`SELECT COALESCE(SUM(c.token_count),0) AS t FROM brain_chunks c
    JOIN brain_documents d ON d.id = c.document_id AND d.workspace_id = c.workspace_id
    WHERE c.workspace_id = ? AND d.status = 'current'`, [ws]);
  return Number(r?.t || 0);
};

// ------------------------------------------------------------------ scope conformance
test('brainStatus agrees with brainUsage and the store from ANY project context', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [
    { external_id: 'a', title: 'Roofing Guide', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: '# Guide\n\nWeld every seam and probe each one.\n' },
    { external_id: 'b', title: 'Roofing Guide', collection: 'knowledge', modified_at: '2026-01-02T00:00:00Z', text: '# Guide\n\nWeld every seam twice and probe each one twice.\n' },
  ]);
  const src = await driveSource(t, adapter);
  await ingestNow(t, src);

  const usage = await SOURCES.brainUsage(t.workspaceId);
  assert.equal(usage.documents, 2, 'ground truth: two current documents');
  const dbConflicts = await one("SELECT COUNT(*) AS n FROM brain_collisions WHERE workspace_id = ? AND status = 'open'", [t.workspaceId]);
  assert.equal(Number(dbConflicts.n), 1, 'ground truth: one open collision');

  for (const pid of [t.projectId, t.otherProjectId]) {
    const s = await SEARCH.brainStatus(t.workspaceId, { projectId: pid });
    assert.equal(s.documents, usage.documents, `documents agree from project ${pid}`);
    assert.equal(s.usage.documents, usage.documents, 'usage block agrees with itself');
    assert.equal(s.usage.indexed_tokens, usage.indexed_tokens, 'token usage agrees');
    assert.equal(s.open_conflicts, 1, `open conflicts agree from project ${pid}`);
    assert.equal(s.status, 'connected', `a workspace with a live Brain never reports empty (project ${pid})`);
    assert.equal(Object.values(s.collections).reduce((a, b) => a + b, 0), s.documents, 'collection counts sum to the headline document count');
  }
  const scoped = await SEARCH.brainStatus(t.workspaceId, { projectId: t.otherProjectId });
  assert.equal(scoped.project?.documents, 0, 'the per-project view is still available, labelled as such');
});

// ------------------------------------------------------------------ conflict count exactness
test('open_conflicts is an exact count, not a list length (never saturates at 100)', async () => {
  const t = await tenant();
  const files = Array.from({ length: 16 }, (_, i) => ({
    external_id: `v${i}`, title: 'Same Title', collection: 'knowledge',
    modified_at: '2026-01-01T00:00:00Z', text: `Body variant ${i} with distinct content ${i}.\n`,
  }));
  const adapter = driveFixture(t, files);
  const src = await driveSource(t, adapter);
  await ingestNow(t, src);
  const dbConflicts = await one("SELECT COUNT(*) AS n FROM brain_collisions WHERE workspace_id = ? AND status = 'open'", [t.workspaceId]);
  assert.equal(Number(dbConflicts.n), 120, '16 same-title documents produce 120 pairwise collisions');
  const s = await SEARCH.brainStatus(t.workspaceId, { projectId: t.projectId });
  assert.equal(s.open_conflicts, 120, 'status reports the exact count past the old 100 cap');
  assert.equal(typeof SEARCH.countCollisions, 'function', 'an exact count helper exists');
  assert.equal(await SEARCH.countCollisions(t.workspaceId, { status: 'open' }), 120);
});

// ------------------------------------------------------------------ cumulative cap, measured in stored tokens
test('the token cap is enforced on STORED chunk tokens, cumulatively, not on whole-text estimates', async () => {
  const t = await tenant();
  const textA = 'Alpha body copy about roofing practice and procedure. '.repeat(10);
  const textB = Array.from({ length: 40 }, (_, i) => `# S${i + 1}\nabc`).join('\n');
  const estA = BRAIN_DOCS.estimateTokens(textA);
  const estB = BRAIN_DOCS.estimateTokens(textB);
  const chunkB = BRAIN_DOCS.chunkText(textB).reduce((n, c) => n + c.token_count, 0);
  assert.ok(chunkB > estB + 10, `precondition: chunk-sum (${chunkB}) must exceed the whole-text estimate (${estB})`);
  const cap = estA + estB + 5; // the old estimate-based brake would sail under this and store more
  await SOURCES.saveBrainSettings(t.workspaceId, { max_indexed_tokens: cap }, { userId: t.userId });

  const adapter = driveFixture(t, [
    { external_id: 'a', title: 'Doc A', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: textA },
    { external_id: 'b', title: 'Doc B', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: textB },
  ]);
  const src = await driveSource(t, adapter);
  const job = await INGEST.startIngest(t.workspaceId, { projectId: t.projectId, sourceId: src.id, actor: ownerOf(t) });
  await INGEST.runIngest(t.workspaceId, job.id);
  const paused = await INGEST.getIngestJob(t.workspaceId, job.id);
  assert.equal(paused.status, 'paused', 'the run pauses BEFORE the file that would cross the cap in stored tokens');
  assert.equal(paused.state?.pause_reason, 'quota_exhausted');
  assert.ok(await storedTokens(t.workspaceId) <= cap, `stored tokens (${await storedTokens(t.workspaceId)}) never exceed the cap (${cap})`);

  await SOURCES.saveBrainSettings(t.workspaceId, { max_indexed_tokens: 100000 }, { userId: t.userId });
  await INGEST.resumeIngest(t.workspaceId, job.id, { actor: ownerOf(t) });
  const done = await INGEST.getIngestJob(t.workspaceId, job.id);
  assert.equal(done.status, 'done');
  assert.equal(done.counts.ingested, 2);
  assert.equal(await storedTokens(t.workspaceId), estA + chunkB, 'after resume the stored total is exactly A + B chunk tokens');
});

// ------------------------------------------------------------------ one runner per job
test('two concurrent runIngest calls on one job ingest each file exactly once', async () => {
  const t = await tenant();
  const files = Array.from({ length: 5 }, (_, i) => ({
    external_id: `f${i}`, title: `File ${i}`, collection: 'knowledge',
    modified_at: '2026-01-01T00:00:00Z', text: `Unique body ${i} about roofing.\n`,
  }));
  const base = CONN.createFixtureAdapter(files);
  const slow = {
    store: base.store, listFiles: base.listFiles,
    async fetchFile(s, id) { await new Promise((r) => setTimeout(r, 25)); return base.fetchFile(s, id); },
  };
  CONN.registerAdapter(`fixture-${t.workspaceId}`, slow);
  const src = await driveSource(t, slow);
  const job = await INGEST.startIngest(t.workspaceId, { projectId: t.projectId, sourceId: src.id, actor: ownerOf(t) });
  await Promise.all([INGEST.runIngest(t.workspaceId, job.id), INGEST.runIngest(t.workspaceId, job.id)]);
  const done = await INGEST.getIngestJob(t.workspaceId, job.id);
  assert.equal(done.status, 'done');
  assert.equal(done.counts.seen, files.length, 'each manifest file is seen exactly once across both runners');
  assert.equal(done.counts.ingested, files.length, 'each file is ingested exactly once');
  assert.equal(done.document_ids.length, files.length, 'the completion list names every created document');
  const usage = await SOURCES.brainUsage(t.workspaceId);
  assert.equal(usage.documents, files.length, 'no duplicate documents were created by the second runner');
});

// ------------------------------------------------------------------ job tally reconciliation
test('reconcileIngestJob rebuilds a job tallies from document provenance, preserving the old values', async () => {
  const t = await tenant();
  const adapter = driveFixture(t, [1, 2, 3].map((n) => ({
    external_id: `r${n}`, title: `Recon ${n}`, collection: 'knowledge',
    modified_at: '2026-01-01T00:00:00Z', text: `Recon body ${n} about roofing.\n`,
  })));
  const src = await driveSource(t, adapter);
  const job = await ingestNow(t, src);
  assert.equal(job.counts.ingested, 3);
  // Simulate the Dec 19 muddle: the job record no longer matches the Brain.
  await q("UPDATE brain_ingest_jobs SET ingested_count = 99, document_ids_json = '[]' WHERE id = ?", [job.id]);
  assert.equal(typeof INGEST.reconcileIngestJob, 'function', 'a reconcile path exists');
  const out = await INGEST.reconcileIngestJob(t.workspaceId, job.id);
  assert.equal(out.reconciled, true);
  const fixed = await INGEST.getIngestJob(t.workspaceId, job.id);
  assert.equal(fixed.counts.ingested, 3, 'ingested is rebuilt from provenance ground truth');
  assert.deepEqual([...fixed.document_ids].sort((a, b) => a - b), [...job.document_ids].sort((a, b) => a - b), 'the document list is rebuilt');
  assert.equal(fixed.state?.reconciled?.previous?.ingested, 99, 'the superseded tally is preserved on the record, not silently rewritten');
  const again = await INGEST.reconcileIngestJob(t.workspaceId, job.id);
  assert.equal(again.reconciled, false, 'a job that already matches ground truth is left alone');
});
