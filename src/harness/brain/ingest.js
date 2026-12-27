// The Brain ingest pipeline (Harness Wave 6, spec §3.9): manifest → screening /
// quarantine → extraction → dedupe → chunk → summarise → index → collision detection,
// run async on the durable jobs queue. The manifest is the countable scope the owner
// confirms before anything runs; the pipeline's completion writes ONE job-level entry
// to the Wave 2 work log carrying the manifest totals — never one row per chunk, and
// never the ingested content itself.
//
// Queue discipline (the Dec 16 checkpoint lesson, applied): the handler returns
// done:true on EVERY path, and the enqueue dedupes for real ({ dedupe: true } with the
// key in the payload). A quota/envelope pause is a state on the ingest job record —
// resumable, not a queue loop: the queue job completes, and resume re-enqueues.
import crypto from 'node:crypto';
import { q, one } from '../../db.js';
import { config } from '../../config.js';
import { enqueue, registerJob } from '../../jobs.js';
import { getSource, quotaFor, markSourceSynced, brainUsage } from './sources.js';
import { getAdapter } from './connectors.js';
import { convertToMarkdown, conversionEnabled } from './convert.js';
import * as DOCS from './documents.js';
import { writeEntry as writeWorkLogEntry, worklogEnabled } from '../worklog.js';
import { getEnvelope, chargeEnvelope } from '../policy.js';

const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const money = (x) => Math.round(Number(x || 0) * 10000) / 10000;
// Processing cost shape (§3.9, no invented prices): extraction is metered in indexed
// tokens at the workspace's own data rate card shape — a flat per-1k-token processing
// figure the manifest shows before confirmation and the envelope caps during the run.
export const PROCESS_USD_PER_1K_TOKENS = 0.002;
export const estimateCostUsd = (tokens) => money((Number(tokens || 0) / 1000) * PROCESS_USD_PER_1K_TOKENS);

// ---------------------------------------------------------------- screening
// Files that appear to hold credentials or keys are quarantined, not indexed, until the
// owner rules on them (§3.9 step 3). Patterns: cloud key ids, private-key blocks,
// token prefixes, and credential assignments — plus credential-shaped file names.
const SECRET_PATTERNS = [
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,})/,
  /(?:aws_secret_access_key|api[_-]?key|client[_-]?secret|password)\s*[:=]\s*\S{8,}/i,
];
const SECRET_NAME = /(?:^|[/._-])(?:aws[-_]?keys?|credentials?|secrets?|\.env|id_rsa|private[-_]?key)(?:[/._-]|$)/i;
export function screenContent(title, text) {
  const hay = `${title || ''}\n${String(text || '').slice(0, 200000)}`;
  if (SECRET_NAME.test(String(title || ''))) return { quarantined: true, reason: 'credential-shaped file name' };
  for (const re of SECRET_PATTERNS) if (re.test(hay)) return { quarantined: true, reason: 'content appears to hold a credential or key' };
  return { quarantined: false };
}

// Extractive summary: the document's own first meaningful lines, tightened — a pointer
// summary for the index, not a generated claim about the content.
export function summarise(text, max = 280) {
  const clean = String(text || '').replace(/^#+\s+/gm, '').split('\n').map((s) => s.trim()).filter(Boolean);
  const out = [];
  let len = 0;
  for (const line of clean) { out.push(line); len += line.length + 1; if (len >= max) break; }
  return out.join(' ').slice(0, max) || null;
}

const jobOut = (r) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id),
  project_id: r.project_id == null ? null : Number(r.project_id),
  source_id: Number(r.source_id), status: r.status,
  actor: parseJson(r.actor_json), envelope_id: r.envelope_id == null ? null : Number(r.envelope_id),
  manifest: parseJson(r.manifest_json), state: parseJson(r.state_json),
  counts: {
    seen: Number(r.seen_count || 0), ingested: Number(r.ingested_count || 0),
    skipped: Number(r.skipped_count || 0), failed: Number(r.failed_count || 0),
    quarantined: Number(r.quarantined_count || 0),
  },
  total_bytes: Number(r.total_bytes || 0), indexed_tokens: Number(r.indexed_tokens || 0),
  cost_usd: Number(r.cost_usd || 0), document_ids: parseJson(r.document_ids_json) || [],
  errors: parseJson(r.errors_json) || [], worklog_sequence_no: r.worklog_sequence_no == null ? null : Number(r.worklog_sequence_no),
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

async function adapterFor(workspaceId, source) {
  const adapter = getAdapter(source.type);
  if (!adapter) throw Object.assign(new Error(`no connector registered for source type '${source.type}'`), { code: 'connector_unavailable' });
  return adapter;
}

async function assertSourceUsable(workspaceId, sourceId, projectId) {
  const source = await getSource(workspaceId, sourceId);
  if (!source || source.project_id !== projectId) throw Object.assign(new Error('source not found in this project'), { code: 'not_found' });
  if (source.status === 'revoked') throw Object.assign(new Error('this source was revoked by the owner; its connector is disabled'), { code: 'source_revoked' });
  if (source.status !== 'active') throw Object.assign(new Error(`this source is ${source.status}`), { code: 'source_not_active' });
  return source;
}

// ---------------------------------------------------------------- the manifest
// The countable scope: files, sizes, types, estimated processing + storage cost, and
// the quota position — shown BEFORE execution (§3.9 step 2). Listing only; nothing is
// fetched or indexed here.
export async function buildManifest(workspaceId, sourceId, { projectId = null } = {}) {
  const source = await assertSourceUsable(workspaceId, sourceId, projectId);
  const adapter = await adapterFor(workspaceId, source);
  const files = await adapter.listFiles(source);
  let bytes = 0, tokens = 0;
  const entries = files.map((f) => {
    const estTokens = DOCS.estimateTokens(f.text || '') || Math.max(1, Math.ceil(Number(f.bytes || 0) / 4));
    const est = f.text ? DOCS.estimateTokens(f.text) : estTokens;
    bytes += Number(f.bytes || 0); tokens += est;
    return {
      external_id: String(f.external_id), title: f.title || String(f.external_id),
      mime: f.mime || null, collection: f.collection || 'knowledge',
      modified_at: f.modified_at || null, bytes: Number(f.bytes || 0), est_tokens: est,
    };
  });
  const quota = await quotaFor(workspaceId);
  return {
    source_id: source.id, source_type: source.type, source_name: source.name, mode: source.mode,
    project_id: projectId ?? source.project_id ?? null,
    files: entries,
    totals: { files: entries.length, bytes, est_tokens: tokens, est_cost_usd: estimateCostUsd(tokens) },
    quota: {
      max_documents: quota.max_documents, max_indexed_tokens: quota.max_indexed_tokens,
      used_documents: quota.usage.documents, used_indexed_tokens: quota.usage.indexed_tokens,
    },
  };
}

// ---------------------------------------------------------------- job lifecycle
export async function startIngest(workspaceId, { projectId = null, sourceId, actor = {}, envelopeId = null } = {}) {
  const ws = Number(workspaceId);
  const source = await assertSourceUsable(ws, sourceId, projectId);
  const manifest = await buildManifest(ws, source.id, { projectId });
  const r = await q(`INSERT INTO brain_ingest_jobs (workspace_id, project_id, source_id, actor_json, envelope_id, status, manifest_json, state_json)
    VALUES (?,?,?,?,?,?,?,?)`,
    [ws, projectId ?? source.project_id ?? null, source.id, JSON.stringify(actor || {}), envelopeId || null,
     'queued', JSON.stringify(manifest), JSON.stringify({ next_index: 0 })]);
  const jobId = Number(r.insertId);
  await enqueue('harness_brain_ingest', { key: `brain_ingest:${jobId}`, ingest_job_id: jobId, projectId: projectId ?? source.project_id ?? null },
    { workspaceId: ws, dedupe: true }).catch(() => {});
  return getIngestJob(ws, jobId);
}

export async function getIngestJob(workspaceId, id) {
  if (!id) return null;
  const row = await one('SELECT * FROM brain_ingest_jobs WHERE id = ? AND workspace_id = ?', [Number(id), Number(workspaceId)]);
  const job = jobOut(row);
  if (job) job.ground_truth = (await groundTruthFor(Number(workspaceId), [job])).get(job.id) || emptyGroundTruth(job);
  return job;
}

export async function listIngestJobs(workspaceId, { projectId, sourceId = null, limit = 50 } = {}) {
  const args = [Number(workspaceId)];
  let where = 'workspace_id = ?';
  if (projectId !== undefined) { where += ' AND project_id <=> ?'; args.push(projectId); }
  if (sourceId) { where += ' AND source_id = ?'; args.push(Number(sourceId)); }
  const rows = await q(`SELECT * FROM brain_ingest_jobs WHERE ${where} ORDER BY id DESC LIMIT ?`, [...args, Math.min(200, Math.max(1, Number(limit) || 50))]);
  const jobs = rows.map(jobOut);
  const truth = await groundTruthFor(Number(workspaceId), jobs);
  for (const job of jobs) job.ground_truth = truth.get(job.id) || emptyGroundTruth(job);
  return jobs;
}

// V121: job tallies rebuilt from document ground truth — at READ time. The
// job record's own counters diverged from the Brain once already (Dec 19:
// the record said 39 ingested, the store held 78). reconcileIngestJob is the
// deliberate repair that rewrites the record; this is the standing read-side
// recount that makes any divergence visible on every read, using the same
// provenance basis as the reconcile (quarantined screening records excluded).
const emptyGroundTruth = (job) => ({
  documents: 0, indexed_tokens: 0, recorded_documents: (job.document_ids || []).length,
  tally_agrees: (job.document_ids || []).length === 0,
  basis: 'brain_documents.provenance_json.ingest_job_id (quarantined excluded)',
});
async function groundTruthFor(workspaceId, jobs) {
  const out = new Map();
  const ids = jobs.map((j) => Number(j.id)).filter((n) => n > 0);
  if (!ids.length) return out;
  const rows = await q(`SELECT CAST(JSON_UNQUOTE(JSON_EXTRACT(d.provenance_json, '$.ingest_job_id')) AS UNSIGNED) AS job_id,
      COUNT(DISTINCT d.id) AS documents, COALESCE(SUM(c.tokens), 0) AS indexed_tokens
    FROM brain_documents d
    LEFT JOIN (SELECT document_id, SUM(token_count) AS tokens FROM brain_chunks WHERE workspace_id = ? GROUP BY document_id) c
      ON c.document_id = d.id
    WHERE d.workspace_id = ? AND JSON_EXTRACT(d.provenance_json, '$.quarantined') IS NULL
      AND CAST(JSON_UNQUOTE(JSON_EXTRACT(d.provenance_json, '$.ingest_job_id')) AS UNSIGNED) IN (${ids.map(() => '?').join(',')})
    GROUP BY job_id`, [Number(workspaceId), Number(workspaceId), ...ids]);
  const byId = new Map(rows.map((r) => [Number(r.job_id), r]));
  for (const job of jobs) {
    const r = byId.get(Number(job.id));
    const documents = Number(r?.documents || 0);
    const recorded = (job.document_ids || []).length;
    out.set(Number(job.id), {
      documents, indexed_tokens: Number(r?.indexed_tokens || 0), recorded_documents: recorded,
      tally_agrees: documents === recorded,
      basis: 'brain_documents.provenance_json.ingest_job_id (quarantined excluded)',
    });
  }
  return out;
}

async function saveJob(job, patch) {
  const fields = {
    status: 'status', manifest_json: 'manifest', state_json: 'state',
    seen_count: 'seen', ingested_count: 'ingested', skipped_count: 'skipped',
    failed_count: 'failed', quarantined_count: 'quarantined',
    total_bytes: 'bytes', indexed_tokens: 'tokens', cost_usd: 'cost',
    document_ids_json: 'docIds', errors_json: 'errors', worklog_sequence_no: 'worklogSeq',
  };
  const sets = [], args = [];
  for (const [col, key] of Object.entries(fields)) {
    if (patch[key] === undefined) continue;
    sets.push(`${col} = ?`);
    args.push(['manifest', 'state', 'docIds', 'errors'].includes(key) ? JSON.stringify(patch[key]) : patch[key]);
  }
  if (!sets.length) return;
  args.push(job.id, job.workspace_id);
  await q(`UPDATE brain_ingest_jobs SET ${sets.join(', ')} WHERE id = ? AND workspace_id = ?`, args);
}

// One work-log entry per ingest job (§3.4/§3.9): actor, source, manifest totals, spend,
// resulting document ids. The content itself is never written here.
async function logIngestCompletion(workspaceId, job, source) {
  if (!worklogEnabled()) return null;
  const totals = {
    seen: job.counts.seen, ingested: job.counts.ingested, skipped: job.counts.skipped,
    failed: job.counts.failed, quarantined: job.counts.quarantined,
    bytes: job.total_bytes, indexed_tokens: job.indexed_tokens,
  };
  const entry = await writeWorkLogEntry({
    workspaceId, projectId: job.project_id, tool: 'harness/brain-ingest',
    actor: job.actor || {}, request: { tool: 'harness/brain-ingest', source_id: source.id, ingest_job_id: job.id },
    response: { state: job.status, ingest_job_id: job.id },
    approver: { kind: 'policy', note: 'Brain ingest ran inside its manifest + quota/envelope rails' },
    resultState: { state: 'written', ingest_job_id: job.id, source_id: source.id, totals, document_ids: job.document_ids },
    state: 'written',
    summary: `Brain ingest #${job.id} from '${source.name}' (${source.type}): ${totals.ingested} ingested, ${totals.skipped} skipped, ${totals.quarantined} quarantined, ${totals.failed} failed — ${totals.indexed_tokens} tokens indexed`,
    costUsd: job.cost_usd,
    verified: { verified: ['manifest totals recorded on the ingest job', 'one job-level work-log entry (no per-chunk rows, no content)'], not_checked: ['factual accuracy of the ingested source content'] },
  }).catch(() => null);
  return entry;
}

// ---------------------------------------------------------------- title hygiene (V120)
// Drive and friends hand back files literally named 'Untitled document' by the
// dozen. Stored under that placeholder, they are unfindable AND they collide
// with each other in collision detection (the Dec 20 conflict flood: the open
// conflicts were dominated by 'Untitled document' titles). At ingest, a
// placeholder title is replaced by a derived one — the document's own first
// heading, its first line, or the source file name — and provenance records
// that the title was derived and from what, so nothing pretends the source
// named it so.
const PLACEHOLDER_TITLES = new Set(['', 'untitled', 'untitled document', 'untitled doc', 'no title', 'untitled.txt', 'untitled.md']);
export const isPlaceholderTitle = (t) => PLACEHOLDER_TITLES.has(String(t || '').trim().toLowerCase());
export function ingestTitle({ rawTitle, entry = {}, text = '' } = {}) {
  const raw = String(rawTitle || '').trim();
  if (!isPlaceholderTitle(raw)) return { title: raw.slice(0, 300), derived: false, source: null, placeholder: false };
  const body = String(text || '');
  const heading = /^#{1,4}\s+(.+)$/m.exec(body)?.[1]?.trim();
  if (heading) return { title: heading.slice(0, 300), derived: true, source: 'heading', placeholder: true };
  const firstLine = body.split('\n').map((l) => l.trim()).find((l) => l.length >= 8);
  if (firstLine) return { title: firstLine.replace(/^#+\s*/, '').slice(0, 300), derived: true, source: 'first_line', placeholder: true };
  const name = String(entry.name || '').trim();
  if (name) return { title: name.replace(/\.[a-z0-9]{2,5}$/i, '').slice(0, 300), derived: true, source: 'file_name', placeholder: true };
  return { title: `Source file ${String(entry.external_id || 'unknown')}`.slice(0, 300), derived: true, source: 'external_id', placeholder: true };
}

// Collision detection (§3.9): two CURRENT documents in the same collection that claim
// the same title but disagree (different content hashes) — or duplicate (same hash,
// different source file) — are recorded as a collision candidate for the owner to pin,
// never silently resolved by ranking.
// V202: collision CREATION is never capped — the Dec 20 conformance contract
// makes the open-conflict count exact (16 same-title documents produce all
// 120 pairwise collisions), and capping creation would falsify that count.
// The throttle lands where the flood actually hurt: placeholder titles (the
// dominant source — dozens of files named 'Untitled document') no longer
// generate collisions at all (V120), and a title derived from the file's
// external id is a label we invented, not a claim by the source, so it never
// generates a title collision either. runIngest records the run's created
// count on the job state for the surfacing/pinning flow.
async function detectCollisions(workspaceId, projectId, doc, { titleDerivedFromId = false } = {}) {
  if (titleDerivedFromId) return 0;
  let created = 0;
  const others = await q(`SELECT * FROM brain_documents WHERE workspace_id = ? AND project_id <=> ? AND collection = ?
    AND status = 'current' AND id <> ? AND LOWER(title) = LOWER(?)`,
    [Number(workspaceId), projectId ?? null, doc.collection, doc.id, doc.title]);
  for (const other of others) {
    const kind = other.content_hash === doc.content_hash ? 'duplicate' : 'conflict';
    const [a, b] = doc.id < Number(other.id) ? [doc.id, Number(other.id)] : [Number(other.id), doc.id];
    const existing = await one(`SELECT id FROM brain_collisions WHERE workspace_id = ? AND document_a_id = ? AND document_b_id = ? AND status = 'open'`,
      [Number(workspaceId), a, b]);
    if (existing) continue;
    await q(`INSERT INTO brain_collisions (workspace_id, project_id, document_a_id, document_b_id, kind, detail_json)
      VALUES (?,?,?,?,?,?)`,
      [Number(workspaceId), projectId ?? null, a, b, kind,
       JSON.stringify({ title: doc.title, collection: doc.collection, reason: kind === 'duplicate' ? 'same content under two source files' : 'same title, different content — the owner pins the authoritative document' })]);
    created += 1;
  }
  return created;
}

// Non-text binaries can never become knowledge: archives, media, and opaque
// blobs are refused from the manifest entry's mime BEFORE any download — a
// 94 MB tarball part is not fetched just to discover it is not text.
const BINARY_MIMES = new Set([
  'application/x-gzip', 'application/gzip', 'application/x-tar', 'application/zip',
  'application/x-zip-compressed', 'application/x-7z-compressed', 'application/x-rar-compressed',
  'application/x-bzip2', 'application/octet-stream',
]);
export function isBinaryEntry(entry) {
  const mime = String(entry?.mime || '').toLowerCase();
  if (!mime) return false;
  return BINARY_MIMES.has(mime) || mime.startsWith('video/') || mime.startsWith('audio/');
}

// ---------------------------------------------------------------- the pipeline
// Processes the manifest in order from the job's resume cursor. Returns the job; the
// queue handler wraps this and always completes (done:true) — a pause is recorded on
// the ingest job itself, and resumeIngest re-enqueues.
export async function runIngest(workspaceId, ingestJobId) {
  const ws = Number(workspaceId);
  let job = await getIngestJob(ws, ingestJobId);
  if (!job) throw Object.assign(new Error('ingest job not found'), { code: 'not_found' });
  if (job.status === 'done') return job;
  // One runner per job (Dec 20, 2026 conformance fix): resumeIngest both
  // enqueues AND runs directly, and the queue handler runs the same job — with
  // no claim, two runners processed ingest job #1 concurrently and saved
  // competing tallies over each other (the record says 39 ingested; the Brain
  // holds 78 documents, and documents 27-65 are missing from its completion
  // list). The claim is one atomic UPDATE: only the runner that flips the job
  // to 'running' proceeds. A stale 'running' (dead runner, untouched for 10
  // minutes) is claimable again.
  const claim = await q("UPDATE brain_ingest_jobs SET status = 'running' WHERE id = ? AND workspace_id = ? AND (status <> 'running' OR updated_at < NOW() - INTERVAL 10 MINUTE)", [job.id, ws]);
  if (!claim.affectedRows) return getIngestJob(ws, job.id);
  const source = await assertSourceUsable(ws, job.source_id, job.project_id);
  const adapter = await adapterFor(ws, source);
  const manifest = job.manifest || (await buildManifest(ws, source.id, { projectId: job.project_id }));
  const state = { next_index: 0, ...(job.state || {}) };
  const counts = { ...job.counts };
  const errors = [...(job.errors || [])];
  const docIds = [...(job.document_ids || [])];
  let totalBytes = job.total_bytes || 0;
  let indexedTokens = job.indexed_tokens || 0;
  // Snapshot semantics: the FIRST ingest of a snapshot source is the snapshot. Later
  // runs of a snapshot source dedupe everything and never version or delete (§3.9);
  // a scheduled-sync source refreshes deltas and applies source deletions.
  const isRefresh = !!source.last_sync_at;
  const applyDeltas = source.mode === 'scheduled_sync' && isRefresh;
  await saveJob(job, { status: 'running', manifest });

  const quota = await quotaFor(ws);
  const seenExternal = new Set();
  const files = manifest.files || [];
  // Checkpoint the tallies after EVERY file, not only at pause/done: a runner
  // that dies mid-segment otherwise loses everything since the last boundary —
  // the second way job #1's record diverged from the Brain it built.
  const persist = async () => saveJob(job, {
    state, seen: counts.seen, ingested: counts.ingested, skipped: counts.skipped,
    failed: counts.failed, quarantined: counts.quarantined, bytes: totalBytes,
    tokens: indexedTokens, cost: estimateCostUsd(indexedTokens), docIds, errors,
  });
  for (let i = state.next_index; i < files.length; i++) {
    const entry = files[i];
    seenExternal.add(String(entry.external_id));
    counts.seen += 1;
    if (isBinaryEntry(entry)) {
      counts.skipped += 1;
      errors.push({ external_id: entry.external_id, error: 'binary_not_ingestable', mime: entry.mime || null });
      state.next_index = i + 1; await persist(); continue;
    }
    let fetched;
    try {
      fetched = await adapter.fetchFile(source, entry.external_id);
    } catch (e) {
      counts.failed += 1; errors.push({ external_id: entry.external_id, error: e.message });
      state.next_index = i + 1; await persist(); continue;
    }
    // Conversion stage (convert.js): a binary in the conversion scope arrives
    // from the connector as buffer + needsConversion. Convert HERE — before
    // the hash, dedupe, chunking, screening and metering below — so the rest
    // of the pipeline only ever sees Markdown. Flag off: the connector's
    // legacy lossy UTF-8 decode stands, byte-identical to before this stage
    // existed. Converter missing or failing: the file FAILS with the
    // converter's code — never a silent fall-back to indexing garbage. An
    // empty extraction (e.g. an image-only deck) SKIPS with an honest
    // no_text_extracted note instead of indexing an empty document.
    let text = fetched.segments ? fetched.text : String(fetched.text ?? fetched.body_md ?? '');
    let conversion = null;
    if (fetched.needsConversion && fetched.buffer && conversionEnabled()) {
      const conv = await convertToMarkdown({ buffer: fetched.buffer, mime: fetched.mime || entry.mime, title: fetched.title || entry.title });
      if (!conv.ok) {
        counts.failed += 1; errors.push({ external_id: entry.external_id, error: conv.code, detail: conv.message });
        state.next_index = i + 1; await persist(); continue;
      }
      if (!conv.text.trim()) {
        counts.skipped += 1; errors.push({ external_id: entry.external_id, error: 'no_text_extracted', converter: conv.converter, kind: conv.kind });
        state.next_index = i + 1; await persist(); continue;
      }
      text = conv.text;
      conversion = { converter: conv.converter, kind: conv.kind, converted_at: new Date().toISOString() };
    }
    const hash = sha(text);
    const existing = await one('SELECT * FROM brain_documents WHERE workspace_id = ? AND source_id = ? AND external_id = ? ORDER BY id DESC LIMIT 1',
      [ws, source.id, String(entry.external_id)]);
    if (existing && existing.content_hash === hash) { counts.skipped += 1; state.next_index = i + 1; await persist(); continue; }
    if (existing && !applyDeltas && isRefresh) { counts.skipped += 1; state.next_index = i + 1; await persist(); continue; }
    // The tokens this file will ACTUALLY store: the exact chunk set writeChunks
    // will persist, summed. The old brake compared estimateTokens(text) — a
    // whole-text estimate — while the store accumulated per-chunk counts; the
    // two diverge (per-chunk rounding, heading lines, segment locators), which
    // is one way 6,767,427 stored tokens landed under a 5,000,000 cap.
    const plannedChunks = fetched.segments
      ? fetched.segments.map((seg) => ({ heading: null, locator: `${seg.start}–${seg.end}`, text: String(seg.text || ''), token_count: DOCS.estimateTokens(seg.text || '') }))
      : DOCS.chunkText(text);
    const plannedTokens = plannedChunks.reduce((n, c) => n + Number(c.token_count || 0), 0);
    let existingTokens = 0;
    if (existing && existing.status === 'current') {
      const ct = await one('SELECT COALESCE(SUM(token_count), 0) AS t FROM brain_chunks WHERE workspace_id = ? AND document_id = ?', [ws, Number(existing.id)]);
      existingTokens = Number(ct?.t || 0);
    }
    const netTokens = plannedTokens - existingTokens;
    // Single-file-over-cap: a file whose OWN stored size exceeds the workspace's
    // whole token cap can never be ingested under this cap — skipping it (with
    // the note) is the only way the run can ever finish; pausing here would
    // re-pause at the same cursor on every resume.
    if (quota.max_indexed_tokens != null && plannedTokens > quota.max_indexed_tokens) {
      counts.skipped += 1;
      errors.push({ external_id: entry.external_id, error: 'file_exceeds_token_cap', est_tokens: plannedTokens, max_indexed_tokens: quota.max_indexed_tokens });
      state.next_index = i + 1; await persist(); continue;
    }
    // Cumulative quota brake, measured against the ground-truth store: usage is
    // re-read per file, so the cap is a hard ceiling across segments, resumes
    // and runs — never arithmetic on this job's own bookkeeping, which re-based
    // under resume on Dec 19 and let the total sail past the cap.
    if (counts.ingested > 0 && (quota.max_indexed_tokens != null || quota.max_documents != null)) {
      const usageNow = await brainUsage(ws);
      if (quota.max_indexed_tokens != null && usageNow.indexed_tokens + netTokens > quota.max_indexed_tokens) {
        state.next_index = i; state.pause_reason = 'quota_exhausted';
        await saveJob(job, { status: 'paused', state, seen: counts.seen, ingested: counts.ingested, skipped: counts.skipped, failed: counts.failed, quarantined: counts.quarantined, bytes: totalBytes, tokens: indexedTokens, cost: estimateCostUsd(indexedTokens), docIds, errors });
        return getIngestJob(ws, job.id);
      }
      if (quota.max_documents != null && !existing && usageNow.documents + 1 > quota.max_documents) {
        state.next_index = i; state.pause_reason = 'quota_documents';
        await saveJob(job, { status: 'paused', state, seen: counts.seen, ingested: counts.ingested, skipped: counts.skipped, failed: counts.failed, quarantined: counts.quarantined, bytes: totalBytes, tokens: indexedTokens, cost: estimateCostUsd(indexedTokens), docIds, errors });
        return getIngestJob(ws, job.id);
      }
    }
    const screen = screenContent(fetched.title || entry.title, text);
    // V120: title hygiene — a placeholder title is derived from the content
    // or the source file before anything is stored under it.
    const titleInfo = ingestTitle({ rawTitle: fetched.title || entry.title, entry: { ...entry, name: fetched.name || entry.name }, text });
    const provenance = {
      source_type: source.type, source_name: source.name, source_id: source.id,
      external_id: String(entry.external_id), source_modified_at: fetched.modified_at || entry.modified_at || null,
      ingest_job_id: job.id, ingested_at: new Date().toISOString(),
      ...(conversion ? { conversion } : {}),
      ...(titleInfo.derived ? { title_derived: true, title_source: titleInfo.source } : {}),
    };
    if (screen.quarantined) {
      counts.quarantined += 1;
      if (!existing) {
        const doc = await DOCS.createDocument(ws, {
          projectId: job.project_id, collection: fetched.collection || entry.collection || 'knowledge',
          title: titleInfo.title, bodyMd: '', summary: null,
          sourceType: source.type, sourceRef: source.name, externalId: String(entry.external_id),
          sourceId: source.id, sourceModifiedAt: fetched.modified_at || entry.modified_at || null,
          provenance: { ...provenance, quarantined: screen.reason }, status: 'quarantined', chunks: [],
        });
        docIds.push(doc.id);
      }
      state.next_index = i + 1; await persist(); continue;
    }
    let doc;
    if (existing) {
      doc = await DOCS.updateDocument(ws, Number(existing.id), {
        title: titleInfo.title, bodyMd: text, summary: summarise(text),
        provenance, sourceModifiedAt: fetched.modified_at || entry.modified_at || null, chunks: plannedChunks,
        updatedBy: `ingest:${job.id}`,
      });
      if (existing.status !== 'current') await DOCS.setDocumentStatus(ws, doc.id, 'current', { updatedBy: `ingest:${job.id}` });
    } else {
      doc = await DOCS.createDocument(ws, {
        projectId: job.project_id, collection: fetched.collection || entry.collection || 'knowledge',
        title: titleInfo.title, bodyMd: text, summary: summarise(text),
        sourceType: source.type, sourceRef: source.name, externalId: String(entry.external_id),
        sourceId: source.id, sourceModifiedAt: fetched.modified_at || entry.modified_at || null,
        provenance, chunks: plannedChunks, updatedBy: `ingest:${job.id}`,
      });
    }
    counts.ingested += 1;
    totalBytes += Number(fetched.bytes || entry.bytes || Buffer.byteLength(text));
    indexedTokens += netTokens;
    if (!docIds.includes(doc.id)) docIds.push(doc.id);
    // V202: the conflict flood's root was placeholder titles colliding with
    // each other — closed at the root by V120 title hygiene above (an
    // external-id-derived label never generates a collision). Real same-title
    // pairs are still ALL recorded: the Dec 20 conformance contract makes the
    // open-conflict count exact, so creation is never capped; instead the
    // run's collision count is recorded on the job state, where the
    // surfacing/pinning flow can throttle what it puts in front of the owner.
    {
      const created = await detectCollisions(ws, job.project_id, doc, {
        titleDerivedFromId: titleInfo.derived && titleInfo.source === 'external_id',
      });
      if (created > 0) state.collisions_created = Number(state.collisions_created || 0) + created;
    }
    state.next_index = i + 1;
    await persist();
  }

  // Source deletions (delta refresh only): a file gone from the listing stops being
  // served as current; its history stays in the log (§3.9).
  if (applyDeltas) {
    const mine = await q('SELECT id, external_id FROM brain_documents WHERE workspace_id = ? AND source_id = ? AND status = ?', [ws, source.id, 'current']);
    for (const row of mine) {
      if (row.external_id && !seenExternal.has(String(row.external_id))) {
        await DOCS.setDocumentStatus(ws, Number(row.id), 'superseded', { updatedBy: `ingest:${job.id}` });
      }
    }
  }

  await markSourceSynced(ws, source.id);
  const cost = estimateCostUsd(indexedTokens);
  await saveJob(job, {
    status: 'done', state: { ...state, next_index: files.length }, seen: counts.seen, ingested: counts.ingested,
    skipped: counts.skipped, failed: counts.failed, quarantined: counts.quarantined,
    bytes: totalBytes, tokens: indexedTokens, cost, docIds, errors,
  });
  job = await getIngestJob(ws, job.id);
  if (job.envelope_id) {
    const env = await getEnvelope(ws, job.envelope_id).catch(() => null);
    if (env) await chargeEnvelope(env, { calls: counts.seen, costUsd: cost, tokens: indexedTokens }).catch(() => {});
  }
  const entry = await logIngestCompletion(ws, job, source);
  if (entry) await saveJob(job, { worklogSeq: entry.sequence_no });
  return getIngestJob(ws, job.id);
}

// Resume a paused job: the record is the state; re-enqueue + (when called from a tool
// or test) run the next slice. The queue row dedupes on the ingest job id.
export async function resumeIngest(workspaceId, ingestJobId, { actor = {} } = {}) {
  const ws = Number(workspaceId);
  const job = await getIngestJob(ws, ingestJobId);
  if (!job) throw Object.assign(new Error('ingest job not found'), { code: 'not_found' });
  if (job.status === 'done') return job;
  await enqueue('harness_brain_ingest', { key: `brain_ingest:${job.id}`, ingest_job_id: job.id, projectId: job.project_id },
    { workspaceId: ws, dedupe: true }).catch(() => {});
  return runIngest(ws, job.id);
}

// Rebuild a job's ingested tally + document list from the ground truth the
// job itself wrote: every document it created or revised carries
// provenance.ingest_job_id (quarantined screening records excluded — they are
// counted in quarantined, never in ingested). The superseded values are
// preserved on the job record (state.reconciled) — history is annotated, never
// silently rewritten. Owner-gated at the tool surface; run for job #1 as the
// named post-deploy step from the Dec 20, 2026 conformance fix.
export async function reconcileIngestJob(workspaceId, ingestJobId) {
  const ws = Number(workspaceId);
  const job = await getIngestJob(ws, ingestJobId);
  if (!job) throw Object.assign(new Error('ingest job not found'), { code: 'not_found' });
  const rows = await q(`SELECT id FROM brain_documents WHERE workspace_id = ?
    AND JSON_UNQUOTE(JSON_EXTRACT(provenance_json, '$.ingest_job_id')) = ?
    AND JSON_EXTRACT(provenance_json, '$.quarantined') IS NULL ORDER BY id`, [ws, String(job.id)]);
  const docIds = rows.map((r) => Number(r.id));
  const sortedMine = [...job.document_ids].sort((a, b) => a - b);
  if (job.counts.ingested === docIds.length && JSON.stringify(sortedMine) === JSON.stringify(docIds)) {
    return { job, reconciled: false };
  }
  const previous = { ingested: job.counts.ingested, document_ids: job.document_ids };
  const state = { ...(job.state || {}), reconciled: { at: new Date().toISOString(), basis: 'brain_documents.provenance_json.ingest_job_id', previous } };
  await saveJob(job, { state, ingested: docIds.length, docIds });
  return { job: await getIngestJob(ws, job.id), reconciled: true, previous };
}

// The queue handler. done:true on every path (see the header note): a failed source or
// a paused job is recorded on the ingest record, not recycled through the queue.
export async function brainIngestJobHandler(job) {
  const ingestJobId = Number(job?.payload?.ingest_job_id || 0);
  const workspaceId = Number(job?.workspace_id || 0);
  if (!config.harness?.brain) return { done: true, result: { skipped: 'flag_off' } };
  if (!ingestJobId || !workspaceId) return { done: true, result: { skipped: 'bad_payload' } };
  try {
    const out = await runIngest(workspaceId, ingestJobId);
    return { done: true, result: { ingest_job_id: ingestJobId, status: out.status, counts: out.counts } };
  } catch (e) {
    await q("UPDATE brain_ingest_jobs SET status = 'failed', errors_json = ? WHERE id = ? AND workspace_id = ?",
      [JSON.stringify([{ error: e.message }]), ingestJobId, workspaceId]).catch(() => {});
    return { done: true, result: { ingest_job_id: ingestJobId, status: 'failed', error: e.message } };
  }
}
registerJob('harness_brain_ingest', brainIngestJobHandler);

// Scheduled sync (per-source opt-in): the worker's schedule pass calls this; it starts
// a refresh ingest for each due scheduled_sync source, deduped per source per day.
export async function ensureBrainSyncJobs() {
  if (!config.harness?.brain) return;
  const due = await q(`SELECT id, workspace_id, project_id FROM brain_sources WHERE workspace_id > 0 AND status = 'active' AND mode = 'scheduled_sync'
    AND (last_sync_at IS NULL OR last_sync_at < NOW() - INTERVAL 1 DAY)`).catch(() => []);
  for (const row of due) {
    await startIngest(Number(row.workspace_id), {
      projectId: row.project_id == null ? null : Number(row.project_id),
      sourceId: Number(row.id), actor: { kind: 'scheduler', via: 'brain_scheduled_sync' },
    }).catch(() => {});
  }
}
