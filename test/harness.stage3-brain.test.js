// Harness Stage 3 — Brain hygiene (ladder V120/V121/V122/V202; V119's cumulative
// brake already shipped with the Dec 20 conformance fix and is not rebuilt here).
// V120: placeholder titles ('Untitled document') get a derived title at ingest —
// heading, first line, or source file name — recorded in provenance.
// V202: collision generation is throttled at its root — placeholder/derived
// titles never generate title collisions, and each run records how many
// collisions it created on the job state. Creation of REAL same-title pairs
// is never capped: the Dec 20 conformance contract makes the open-conflict
// count exact.
// V121: ingest job read-back carries ground_truth — the documents and indexed
// tokens actually in the store under the job's provenance — next to the job's
// own bookkeeping, with tally_agrees saying whether they match.
// V122: a source's sync is shown as an age + state, not a bare timestamp.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_stage3
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-stage3';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const SOURCES = await import('../src/harness/brain/sources.js');
const CONN = await import('../src/harness/brain/connectors.js');
const INGEST = await import('../src/harness/brain/ingest.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `s3-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `S3 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `s3-${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}
const ownerOf = (t) => ({ user_id: t.userId, kind: 'session' });
function driveFixture(t, files) {
  const adapter = CONN.createFixtureAdapter(files);
  CONN.registerAdapter(`fixture-${t.workspaceId}`, adapter);
  return adapter;
}
async function driveSource(t) {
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

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- V120 title hygiene ----------------

test('ingestTitle: real titles pass through; placeholders derive from heading, first line, then file name', () => {
  const real = INGEST.ingestTitle({ rawTitle: 'TPO pricing 2026', entry: { external_id: 'f1' }, text: 'anything' });
  assert.equal(real.title, 'TPO pricing 2026');
  assert.equal(real.derived, false);

  const heading = INGEST.ingestTitle({ rawTitle: 'Untitled document', entry: { external_id: 'f2' }, text: '# Crew safety checklist\n\nBody text.' });
  assert.equal(heading.title, 'Crew safety checklist');
  assert.equal(heading.derived, true);
  assert.equal(heading.source, 'heading');

  const firstLine = INGEST.ingestTitle({ rawTitle: '', entry: { external_id: 'f3' }, text: 'Warranty terms for shingle roofs\nMore detail follows.' });
  assert.equal(firstLine.title, 'Warranty terms for shingle roofs');
  assert.equal(firstLine.source, 'first_line');

  const fromName = INGEST.ingestTitle({ rawTitle: 'Untitled', entry: { external_id: 'drive-file-9', name: 'gutter-estimate-2026.txt' }, text: '' });
  assert.equal(fromName.title, 'gutter-estimate-2026');
  assert.equal(fromName.source, 'file_name');
});

test('ingest: two Untitled documents land under derived titles and generate NO title collisions', async () => {
  const t = await tenant();
  driveFixture(t, [
    { external_id: 'u1', title: 'Untitled document', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: '# Alpha roofing notes\nAlpha body about membranes.' },
    { external_id: 'u2', title: 'Untitled document', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: '# Beta gutter notes\nBeta body about gutters.' },
  ]);
  const src = await driveSource(t);
  const job = await ingestNow(t, src);
  assert.equal(job.counts.ingested, 2);
  const docs = await q('SELECT title, provenance_json FROM brain_documents WHERE workspace_id=? ORDER BY id', [t.workspaceId]);
  assert.deepEqual(docs.map((d) => d.title), ['Alpha roofing notes', 'Beta gutter notes']);
  const prov = typeof docs[0].provenance_json === 'string' ? JSON.parse(docs[0].provenance_json) : docs[0].provenance_json;
  assert.equal(prov.title_derived, true);
  const collisions = await q('SELECT COUNT(*) AS c FROM brain_collisions WHERE workspace_id=?', [t.workspaceId]);
  assert.equal(Number(collisions[0].c), 0, 'placeholder titles must not flood the conflict queue');
});

// ---------------- V202 collision accounting ----------------

test('collision accounting: real same-title pairs are ALL recorded (conformance contract) and counted on the job', async () => {
  const t = await tenant();
  const files = [];
  for (let i = 0; i < 6; i++) {
    files.push({ external_id: `d${i}`, title: 'Shared Title', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: `Distinct content number ${i} with its own facts.` });
  }
  driveFixture(t, files);
  const src = await driveSource(t);
  const job = await ingestNow(t, src);
  assert.equal(job.counts.ingested, 6);
  const collisions = await q("SELECT COUNT(*) AS c FROM brain_collisions WHERE workspace_id=? AND status='open'", [t.workspaceId]);
  assert.equal(Number(collisions[0].c), 15, 'C(6,2) pairwise collisions — creation is never capped (exact-count contract)');
  assert.equal(job.state.collisions_created, 15, 'the run records how many collisions it created, for the pinning flow');
});

// ---------------- V121 ground-truth tallies ----------------

test('ground truth: job read-back recounts documents + tokens from the store, and flags a bookkeeping divergence', async () => {
  const t = await tenant();
  driveFixture(t, [
    { external_id: 'g1', title: 'Guide One', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: '# Guide One\nFirst guide body.' },
    { external_id: 'g2', title: 'Guide Two', collection: 'knowledge', modified_at: '2026-01-01T00:00:00Z', text: '# Guide Two\nSecond guide body.' },
  ]);
  const src = await driveSource(t);
  const job = await ingestNow(t, src);
  assert.equal(job.ground_truth.documents, 2, 'ground truth counts the documents the job actually created');
  assert.ok(job.ground_truth.indexed_tokens > 0, 'ground truth sums the stored chunk tokens');
  assert.equal(job.ground_truth.tally_agrees, true, 'a healthy job agrees with the store');

  // Simulate the Dec 19 job-#1 divergence: the job record loses its document list.
  await q("UPDATE brain_ingest_jobs SET document_ids_json='[]' WHERE id=? AND workspace_id=?", [job.id, t.workspaceId]);
  const reread = await INGEST.getIngestJob(t.workspaceId, job.id);
  assert.equal(reread.ground_truth.documents, 2, 'ground truth still reads the store, not the record');
  assert.equal(reread.ground_truth.recorded_documents, 0);
  assert.equal(reread.ground_truth.tally_agrees, false, 'the divergence is surfaced, not smoothed over');
});

// ---------------- V122 sync age ----------------

test('sync age: a source reports never_synced, then fresh, then stale as its last sync ages', async () => {
  const t = await tenant();
  const src = await driveSource(t);
  const listed1 = await SOURCES.listSources(t.workspaceId, { projectId: t.projectId });
  assert.equal(listed1[0].sync_state, 'never_synced');
  assert.equal(listed1[0].sync_age_seconds, null);

  await SOURCES.markSourceSynced(t.workspaceId, src.id);
  const listed2 = await SOURCES.listSources(t.workspaceId, { projectId: t.projectId });
  assert.equal(listed2[0].sync_state, 'fresh');
  assert.ok(listed2[0].sync_age_seconds >= 0 && listed2[0].sync_age_seconds < 3600);

  await q("UPDATE brain_sources SET last_sync_at = UTC_TIMESTAMP() - INTERVAL 3 DAY WHERE id=? AND workspace_id=?", [src.id, t.workspaceId]);
  const listed3 = await SOURCES.listSources(t.workspaceId, { projectId: t.projectId });
  assert.equal(listed3[0].sync_state, 'stale');
  assert.ok(listed3[0].sync_age_seconds > 2 * 86400);
});
