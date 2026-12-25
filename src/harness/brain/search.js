// Brain retrieval (Harness Wave 6, spec §3.9): what the AI receives is knowledge, not
// files — ranked chunks and just-in-time document reads, every one carrying provenance
// (document title, source, external id, source date, locator) so a citing AI can always
// say where a fact came from. Retrieval only ever serves CURRENT documents of the
// caller's own workspace (+ project): quarantined and superseded copies are not
// served, and a direct id from another tenant resolves to nothing — the isolation is
// in the WHERE clause, not in a check after the fact.
import { q, one } from '../../db.js';
import * as DOCS from './documents.js';
import { quotaFor, listSources, brainCounts } from './sources.js';
import { listIngestJobs } from './ingest.js';

const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

const provenanceOf = (r) => ({
  document_title: r.doc_title,
  collection: r.doc_collection,
  source_type: r.doc_source_type || null,
  source: r.doc_source_ref || r.doc_source_type || null,
  source_id: r.doc_source_id == null ? null : Number(r.doc_source_id),
  external_id: r.doc_external_id || null,
  source_date: r.doc_source_modified_at || null,
  locator: r.locator || r.heading || null,
  pinned: !!Number(r.doc_pinned || 0),
  version: Number(r.doc_version || 1),
});

// Ranked chunk search: term-hit scoring over the workspace's own chunks, pinned
// (owner-authoritative) documents first — a pinned price sheet outranks the copy it
// superseded, which is not served at all.
export async function searchBrain(workspaceId, { projectId = undefined, query = '', collection = null, limit = 10, collections = null } = {}) {
  const ws = Number(workspaceId);
  const terms = String(query || '').split(/\s+/).filter((t) => t.length >= 3).slice(0, 6);
  if (!terms.length) return [];
  // Harness Wave 8c: a seat's collection visibility (collections = the allowed
  // set; null = unrestricted). Enforcement is by absence — out-of-scope
  // collections are filtered in the query, never flagged in the result.
  if (collections != null) {
    if (!collections.length) return [];
    if (collection && !collections.includes(String(collection))) return [];
  }
  const args = [ws];
  let where = "c.workspace_id = ? AND d.status = 'current'";
  if (projectId !== undefined) { where += ' AND c.project_id <=> ?'; args.push(projectId); }
  if (collection) { where += ' AND d.collection = ?'; args.push(String(collection)); }
  if (collections != null) { where += ` AND d.collection IN (${collections.map(() => '?').join(',')})`; args.push(...collections.map(String)); }
  const likes = terms.map(() => 'c.text LIKE ?').join(' OR ');
  for (const t of terms) args.push(`%${t}%`);
  const rows = await q(`SELECT c.*, d.title AS doc_title, d.collection AS doc_collection, d.source_type AS doc_source_type,
      d.source_ref AS doc_source_ref, d.source_id AS doc_source_id, d.external_id AS doc_external_id,
      d.source_modified_at AS doc_source_modified_at, d.pinned AS doc_pinned, d.version AS doc_version
    FROM brain_chunks c JOIN brain_documents d ON d.id = c.document_id AND d.workspace_id = c.workspace_id
    WHERE ${where} AND (${likes}) LIMIT 200`, args);
  const scored = rows.map((r) => {
    const text = String(r.text || '').toLowerCase();
    const score = terms.reduce((n, t) => n + (text.includes(t.toLowerCase()) ? 1 : 0), 0) + (Number(r.doc_pinned) ? 100 : 0);
    return { r, score };
  }).filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.r.id - b.r.id)
    .slice(0, Math.min(50, Math.max(1, Number(limit) || 10)));
  return scored.map(({ r }) => ({
    chunk_id: Number(r.id), document_id: Number(r.document_id), ordinal: Number(r.ordinal),
    heading: r.heading || null, locator: r.locator || null, text: r.text, token_count: Number(r.token_count || 0),
    provenance: provenanceOf(r),
  }));
}

// Just-in-time document read: the document + its chunks, with provenance. Scoped by
// workspace in the query itself — another tenant's id returns null, full stop.
export async function getBrainDocument(workspaceId, { projectId = undefined, id, collections = null } = {}) {
  const doc = await DOCS.getDocument(workspaceId, { id });
  if (!doc) return null;
  if (projectId !== undefined && doc.project_id !== (projectId ?? null)) return null;
  if (doc.status === 'quarantined') return null;
  // Wave 8c: a document in a collection the caller's seat may not see
  // resolves to nothing — the same null as a document that does not exist.
  if (collections != null && !collections.includes(doc.collection)) return null;
  const chunks = await DOCS.getChunks(workspaceId, doc.id);
  const loaded = await DOCS.recordLoad(workspaceId, doc.id);
  return {
    ...loaded,
    chunks,
    provenance: {
      document_title: doc.title, collection: doc.collection,
      source_type: doc.source_type, source: doc.source_ref || doc.source_type,
      source_id: doc.source_id, external_id: doc.external_id,
      source_date: doc.source_modified_at, locator: null, pinned: doc.pinned, version: doc.version,
    },
  };
}

// ---------------------------------------------------------------- collisions
const collisionOut = (r) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id),
  project_id: r.project_id == null ? null : Number(r.project_id),
  document_a_id: Number(r.document_a_id), document_b_id: Number(r.document_b_id),
  kind: r.kind, detail: parseJson(r.detail_json), status: r.status,
  pinned_document_id: r.pinned_document_id == null ? null : Number(r.pinned_document_id),
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

// The exact open-collision count (COUNT(*), never a list length): the status
// surface used to report listCollisions(...).length with the default limit of
// 100, so the live Brain's conflict count saturated at exactly 100 while the
// store held more (Dec 20, 2026 audit). Lists are for pages; counts are COUNTs.
export async function countCollisions(workspaceId, { projectId = undefined, status = 'open', collections = null } = {}) {
  const ws = Number(workspaceId);
  if (collections != null) {
    if (!collections.length) return 0;
    const args = [ws, ...collections.map(String)];
    let where = `x.workspace_id = ? AND d.collection IN (${collections.map(() => '?').join(',')})`;
    if (status) { where += ' AND x.status = ?'; args.push(String(status)); }
    if (projectId !== undefined) { where += ' AND x.project_id <=> ?'; args.push(projectId); }
    const row = await one(`SELECT COUNT(*) AS n FROM brain_collisions x
      JOIN brain_documents d ON d.id = x.document_a_id AND d.workspace_id = x.workspace_id WHERE ${where}`, args);
    return Number(row?.n || 0);
  }
  const args = [ws];
  let where = 'workspace_id = ?';
  if (status) { where += ' AND status = ?'; args.push(String(status)); }
  if (projectId !== undefined) { where += ' AND project_id <=> ?'; args.push(projectId); }
  const row = await one(`SELECT COUNT(*) AS n FROM brain_collisions WHERE ${where}`, args);
  return Number(row?.n || 0);
}

export async function listCollisions(workspaceId, { projectId = undefined, status = 'open', limit = 100 } = {}) {
  const args = [Number(workspaceId)];
  let where = 'workspace_id = ?';
  if (status) { where += ' AND status = ?'; args.push(String(status)); }
  if (projectId !== undefined) { where += ' AND project_id <=> ?'; args.push(projectId); }
  const rows = await q(`SELECT * FROM brain_collisions WHERE ${where} ORDER BY id DESC LIMIT ?`,
    [...args, Math.min(500, Math.max(1, Number(limit) || 100))]);
  return rows.map(collisionOut);
}

// Pin-authoritative: the owner's ruling on a collision. The pinned document stays
// current and ranks first; every other document in an open collision with it is
// marked superseded and the collision resolves. Pinning is the owner's tap — nothing
// in ranking or ingest ever pins on its own.
export async function pinDocument(workspaceId, documentId, { projectId, by = {} } = {}) {
  const ws = Number(workspaceId);
  const doc = await DOCS.getDocument(ws, { id: documentId, projectId });
  if (!doc) return null;
  await q('UPDATE brain_documents SET pinned = 1 WHERE id = ? AND workspace_id = ?', [doc.id, ws]);
  const open = await listCollisions(ws, { projectId: doc.project_id, status: 'open', limit: 500 });
  for (const c of open) {
    if (c.document_a_id !== doc.id && c.document_b_id !== doc.id) continue;
    const otherId = c.document_a_id === doc.id ? c.document_b_id : c.document_a_id;
    if (!await DOCS.getDocument(ws, { id: otherId, projectId: doc.project_id })) continue;
    await DOCS.setDocumentStatus(ws, otherId, 'superseded', { updatedBy: 'brain:pin-authoritative' });
    await q("UPDATE brain_collisions SET status = 'resolved', pinned_document_id = ? WHERE id = ? AND workspace_id = ?", [doc.id, c.id, ws]);
  }
  return DOCS.getDocument(ws, { id: doc.id });
}

// ---------------------------------------------------------------- status (brief + screens)
// Pointers only: status, collection counts, pinned titles, recent changes, open
// conflicts, usage vs quota. No content — the brief's Brain section lives inside
// the existing token ceiling (§3.1).
//
// CONFORMANCE (Dec 20, 2026): the headline numbers — documents, collections,
// open_conflicts, usage — all come from brainCounts (sources.js), the one
// counting function over the ground-truth tables, in the workspace scope (or
// the seat's collection scope). They therefore agree with each other and with
// brainUsage from ANY caller's project context. Before this fix the headline
// counts were filtered by the caller's project_id while usage was workspace-
// wide, so a caller standing in any other project was told "empty / 0 / 0" in
// the same payload that reported 78 documents / 6,767,427 tokens of usage.
// The caller's own project view is still available, labelled, under `project`.
export async function brainStatus(workspaceId, { projectId = undefined, collections = null } = {}) {
  const ws = Number(workspaceId);
  const counts = await brainCounts(ws, { collections });
  // Headline collection breakdown — same scope as the headline document count,
  // so the parts sum to the whole by construction.
  const headArgs = [ws];
  let headWhere = "workspace_id = ? AND status = 'current'";
  if (collections != null) {
    if (!collections.length) headWhere += ' AND 1 = 0';
    else { headWhere += ` AND collection IN (${collections.map(() => '?').join(',')})`; headArgs.push(...collections.map(String)); }
  }
  const byCollection = await q(`SELECT collection, COUNT(*) AS n FROM brain_documents WHERE ${headWhere} GROUP BY collection`, headArgs);
  const collectionCounts = {};
  for (const r of byCollection) collectionCounts[r.collection] = Number(r.n);
  // The caller's project view (pointers + its own counts, labelled as scoped).
  const args = [ws];
  let where = "workspace_id = ? AND status = 'current'";
  if (projectId !== undefined) { where += ' AND project_id <=> ?'; args.push(projectId); }
  if (collections != null) {
    if (!collections.length) where += ' AND 1 = 0';
    else { where += ` AND collection IN (${collections.map(() => '?').join(',')})`; args.push(...collections.map(String)); }
  }
  const pinnedRows = await q(`SELECT id, title, collection FROM brain_documents WHERE ${where} AND pinned = 1 ORDER BY title LIMIT 10`, args);
  const recentRows = await q(`SELECT id, title, collection, version, updated_at FROM brain_documents WHERE ${where} ORDER BY updated_at DESC, id DESC LIMIT 5`, args);
  let projectView = null;
  if (projectId !== undefined) {
    const projRows = await q(`SELECT collection, COUNT(*) AS n FROM brain_documents WHERE ${where} GROUP BY collection`, args);
    const projCollections = {};
    for (const r of projRows) projCollections[r.collection] = Number(r.n);
    projectView = {
      id: projectId,
      documents: Object.values(projCollections).reduce((a, b) => a + b, 0),
      collections: projCollections,
      open_conflicts: await countCollisions(ws, { projectId, status: 'open', collections }),
    };
  }
  const quota = await quotaFor(ws);
  const sources = await listSources(ws, { projectId });
  const anySource = collections != null ? sources.length > 0 : (await listSources(ws, {})).length > 0;
  const jobs = await listIngestJobs(ws, { projectId, limit: 5 });
  return {
    status: counts.documents > 0 || anySource ? 'connected' : 'empty',
    collections: collectionCounts,
    documents: counts.documents,
    chunks: counts.chunks,
    project: projectView,
    pinned: pinnedRows.map((r) => ({ id: Number(r.id), title: r.title, collection: r.collection })),
    recent_changes: recentRows.map((r) => ({ id: Number(r.id), title: r.title, collection: r.collection, version: Number(r.version), at: r.updated_at })),
    open_conflicts: counts.open_conflicts,
    usage: { documents: counts.documents, indexed_tokens: counts.indexed_tokens, max_documents: quota.max_documents, max_indexed_tokens: quota.max_indexed_tokens, plan: quota.plan },
    sources: sources.map((s) => ({ id: s.id, type: s.type, name: s.name, mode: s.mode, status: s.status, last_sync_at: s.last_sync_at })),
    recent_jobs: jobs.map((j) => ({ id: j.id, status: j.status, counts: j.counts, source_id: j.source_id })),
  };
}
