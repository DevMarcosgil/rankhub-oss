// Brain file conversion — the ingest proof (db test, real converter).
// The Dec 26, 2026 bake-off in miniature, run through the REAL pipeline:
// four fixture files (test/fixtures/brain-convert/, generated from known
// content) ride a fixture connector exactly as the Drive adapter now hands
// binaries over — raw buffer + needsConversion, with `text` set to the
// legacy lossy UTF-8 decode — and the converted Markdown must be what lands
// in brain_documents: every ground-truth value present, chunks written,
// provenance carrying the conversion record. The DOCX ground truth is
// asserted ABSENT from the legacy decode (it sits inside deflated zip XML),
// so its presence in the stored body can only have come from conversion.
// Companion cases: flag OFF restores the legacy garbage byte-for-byte (no
// ground truth, no conversion provenance), and flag ON with no converter
// installed FAILS the file with conversion_unavailable — never garbage.
// Known-acceptable imperfections (from the bake-off, recorded not blessed):
// MarkItDown's XLSX header row ("Unnamed: 1") and PPTX slide-number comments
// are cosmetic; the PPTX ground truth lives in speaker notes because the
// deck's slides carry no text — the same shape as the real facility deck.
// Run with its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://.../rankhub_test_markitdown node --test test/harness.brain-convert.db.test.js
// The real MarkItDown CLI is required: BRAIN_CONVERT_TEST_CMD, else the
// bake-off venv's binary, else `markitdown` on PATH. Absence fails loudly —
// this test exists to prove the real converter path, not a stub of it.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-markitdown';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const SOURCES = await import('../src/harness/brain/sources.js');
const CONN = await import('../src/harness/brain/connectors.js');
const INGEST = await import('../src/harness/brain/ingest.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures', 'brain-convert');
const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
// Ground truth baked into the fixture files at generation time.
const CASES = [
  { file: 'gt-proposal.pdf', kind: 'pdf', title: 'GT Proposal.pdf', values: ['GT-PDF-7311', '$4,731.11'] },
  { file: 'gt-bid.docx', kind: 'docx', title: 'GT Bid.docx', values: ['GT-DOCX-2468', '$8,246.68'] },
  { file: 'gt-workbook.xlsx', kind: 'xlsx', title: 'GT Workbook.xlsx', values: ['GT-XLSX-9753', '975300', '1975300'] },
  { file: 'gt-deck.pptx', kind: 'pptx', title: 'GT Deck.pptx', values: ['GT-PPTX-8642', '$6,864.20'] },
];
const bufferOf = (file) => readFileSync(path.join(FIXTURES, file));
// Exactly the shape the Drive adapter returns for a conversion-scope binary:
// raw bytes + needsConversion, `text` = the legacy lossy decode of the bytes.
const asFetched = (c) => {
  const buffer = bufferOf(c.file);
  return {
    external_id: `fx-${c.kind}`, title: c.title, mime: MIME[c.kind], collection: 'knowledge',
    modified_at: '2026-12-26T00:00:00Z', buffer, needsConversion: true, text: buffer.toString('utf8'),
  };
};

function resolveMarkitdown() {
  const candidates = [
    process.env.BRAIN_CONVERT_TEST_CMD,
    path.join(process.env.HOME || '', 'workspace/your_files/markitdown-bakeoff-2026-12-26/work/venv/bin/markitdown'),
    'markitdown',
  ].filter(Boolean);
  for (const cmd of candidates) {
    if (cmd.includes('/') && !existsSync(cmd)) continue;
    const probe = spawnSync(cmd, ['--help'], { timeout: 30000 });
    if (!probe.error && (probe.status === 0 || String(probe.stdout || '').includes('markitdown'))) return cmd;
  }
  return null;
}
const MARKITDOWN = resolveMarkitdown();

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `md-${seq}@example.com`, password: 'longenough123', workspaceName: `MD Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `md-${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}
const ownerOf = (t) => ({ user_id: t.userId, kind: 'session' });
async function ingestFixtureFiles(t, files) {
  const adapter = CONN.createFixtureAdapter(files);
  CONN.registerAdapter(`fixture-md-${t.workspaceId}`, adapter);
  const source = await SOURCES.connectSource(t.workspaceId, {
    projectId: t.projectId, type: `fixture-md-${t.workspaceId}`, name: 'Fixture Binaries',
    scope: { folders: ['/'] }, mode: 'snapshot', consentBy: ownerOf(t),
  });
  const job = await INGEST.startIngest(t.workspaceId, { projectId: t.projectId, sourceId: source.id, actor: ownerOf(t) });
  await INGEST.runIngest(t.workspaceId, job.id);
  return { source, job: await INGEST.getIngestJob(t.workspaceId, job.id) };
}

const savedFlag = config.brainFileConversion;
const savedCmd = config.brainMarkitdownCmd;
before(async () => {
  assert.ok(ok, 'test database must be available');
  assert.ok(MARKITDOWN, 'the real markitdown CLI is required for this proof (BRAIN_CONVERT_TEST_CMD, the bake-off venv, or PATH) — absence is a failure, not a skip');
  config.brainMarkitdownCmd = MARKITDOWN;
});
after(async () => { config.brainFileConversion = savedFlag; config.brainMarkitdownCmd = savedCmd; await closePool(); });
beforeEach(async () => { await resetTables(); });

test('PDF/DOCX/XLSX/PPTX convert before chunk/index/meter: every ground-truth value lands in brain_documents', async () => {
  config.brainFileConversion = true;
  const t = await tenant();
  const { source, job } = await ingestFixtureFiles(t, CASES.map(asFetched));
  assert.equal(job.counts.failed, 0, `no conversion failures: ${JSON.stringify(job.errors)}`);
  assert.equal(job.counts.ingested, 4, 'all four binaries ingested');
  assert.ok(job.indexed_tokens > 0, 'tokens were metered — from the converted text');

  // The control: the DOCX ground truth cannot be in the legacy decode.
  const legacyDocx = bufferOf('gt-bid.docx').toString('utf8');
  assert.ok(!legacyDocx.includes('GT-DOCX-2468'), 'control holds: legacy decode does not contain the DOCX ground truth');

  for (const c of CASES) {
    const doc = await one('SELECT * FROM brain_documents WHERE workspace_id = ? AND source_id = ? AND external_id = ? ORDER BY id DESC LIMIT 1',
      [t.workspaceId, source.id, `fx-${c.kind}`]);
    assert.ok(doc, `${c.kind}: a document was stored`);
    for (const v of c.values) assert.ok(String(doc.body_md).includes(v), `${c.kind}: ground truth '${v}' is in the stored body`);
    const prov = typeof doc.provenance_json === 'string' ? JSON.parse(doc.provenance_json) : doc.provenance_json;
    assert.equal(prov?.conversion?.kind, c.kind, `${c.kind}: provenance records the conversion`);
    assert.equal(prov?.conversion?.converter, 'markitdown-cli', `${c.kind}: provenance names the converter`);
    const chunks = await one('SELECT COUNT(*) AS n, COALESCE(SUM(token_count),0) AS tokens FROM brain_chunks WHERE workspace_id = ? AND document_id = ?', [t.workspaceId, doc.id]);
    assert.ok(Number(chunks.n) >= 1 && Number(chunks.tokens) > 0, `${c.kind}: chunks were written and tokenised from the converted text`);
    const hit = (String(doc.body_md).match(/GT-[A-Z]+-\d+/g) || [])[0];
    assert.ok(hit && c.values.includes(hit), `${c.kind}: the indexed text is the document's own content (${hit})`);
  }
});

test('flag off: the same DOCX ingests as the legacy lossy decode — no ground truth, no conversion provenance', async () => {
  config.brainFileConversion = false;
  const t = await tenant();
  const c = CASES[1];
  const { source, job } = await ingestFixtureFiles(t, [asFetched(c)]);
  assert.equal(job.counts.ingested, 1, 'flag off still ingests (legacy behavior preserved)');
  const doc = await one('SELECT * FROM brain_documents WHERE workspace_id = ? AND source_id = ? AND external_id = ? ORDER BY id DESC LIMIT 1',
    [t.workspaceId, source.id, 'fx-docx']);
  assert.ok(doc);
  assert.equal(String(doc.body_md), bufferOf('gt-bid.docx').toString('utf8'), 'flag-off body is byte-identical to the legacy decode');
  assert.ok(!String(doc.body_md).includes('GT-DOCX-2468'), 'flag off: ground truth absent — the on-path test above is not vacuous');
  const prov = typeof doc.provenance_json === 'string' ? JSON.parse(doc.provenance_json) : doc.provenance_json;
  assert.equal(prov?.conversion, undefined, 'flag off: no conversion provenance');
});

test('flag on but converter missing: the file fails as conversion_unavailable and nothing is indexed', async () => {
  config.brainFileConversion = true;
  config.brainMarkitdownCmd = '/nonexistent/path/markitdown';
  try {
    const t = await tenant();
    const { job } = await ingestFixtureFiles(t, [asFetched(CASES[0])]);
    assert.equal(job.counts.ingested, 0, 'nothing ingested without a converter');
    assert.equal(job.counts.failed, 1, 'the file failed honestly');
    assert.ok(job.errors.some((e) => e.error === 'conversion_unavailable'), `error carries conversion_unavailable: ${JSON.stringify(job.errors)}`);
    const docs = await one('SELECT COUNT(*) AS n FROM brain_documents WHERE workspace_id = ?', [t.workspaceId]);
    assert.equal(Number(docs.n), 0, 'no garbage document was stored');
  } finally {
    config.brainMarkitdownCmd = MARKITDOWN;
  }
});
