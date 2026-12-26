// The Brain document substrate (spec §3.9) — planted by Harness Wave 5 with the
// `procedures` collection (SOPs, §3.5) as its first citizen, and built as the general
// store Wave 6 generalises to all business knowledge: one knowledge copy per document,
// stored as retrievable chunks with provenance, always scoped workspace_id + project_id.
// A retrieval query physically cannot address another tenant's chunks — the External User
// isolation standard applied to knowledge.
//
// Documents carry the Agent Skills shape where the collection is procedures (name/title +
// description metadata, a Markdown body, bundled references), but nothing here is
// SOP-specific: collections, source type/ref, external id, version, status
// (current | superseded | quarantined | archived), content hash and summary are the
// general §3.9 record. Wave 6 adds sources + ingest jobs on top of these tables.
import crypto from 'node:crypto';
import { q, one } from '../../db.js';
import { stampActivationEvent } from '../../activation-events.js';

const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
// MariaDB DATETIME rejects ISO 'T…Z' strings — normalise any incoming timestamp.
const dt = (v) => (v == null ? null : String(v).replace('T', ' ').replace(/\.\d+(Z|[+-]\d{2}:?\d{2})?$/, '').replace(/Z$/, '').slice(0, 19) || null);
export const estimateTokens = (text) => Math.max(1, Math.ceil(String(text || '').length / 4));

// Chunking: split on Markdown headings first (the heading becomes the chunk's locator
// context), then pack paragraphs up to ~1,200 chars per chunk. A video-sourced document
// (Wave 6) will pass explicit locators (timestamp ranges); the shape already carries one.
export function chunkText(body, { maxChars = 1200 } = {}) {
  const text = String(body || '');
  const chunks = [];
  let heading = null;
  let buf = '';
  const flush = () => {
    const t = buf.trim();
    if (t) chunks.push({ heading, locator: heading, text: t, token_count: estimateTokens(t) });
    buf = '';
  };
  for (const line of text.split('\n')) {
    const h = /^#{1,4}\s+(.*)$/.exec(line);
    if (h) { flush(); heading = h[1].trim().slice(0, 300); buf = line + '\n'; continue; }
    if ((buf + line).length > maxChars && buf.trim()) flush();
    buf += line + '\n';
  }
  flush();
  return chunks.length ? chunks : [{ heading: null, locator: null, text: '', token_count: 0 }];
}

const docOut = (r, { withBody = true } = {}) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id),
  project_id: r.project_id == null ? null : Number(r.project_id),
  collection: r.collection, source_type: r.source_type || null, source_ref: r.source_ref || null,
  external_id: r.external_id || null, slug: r.slug || null,
  // Wave 6 generalisation fields (migration 844): which connected source the knowledge
  // copy came from, when the source last changed it, and the owner's authoritative pin.
  source_id: r.source_id == null ? null : Number(r.source_id),
  source_modified_at: r.source_modified_at || null,
  pinned: !!Number(r.pinned || 0),
  title: r.title, description: r.description ?? null,
  ...(withBody ? { body_md: r.body_md ?? null } : {}),
  summary: r.summary ?? null,
  references: parseJson(r.references_json) || [],
  provenance: parseJson(r.provenance_json) || null,
  content_hash: r.content_hash || null,
  version: Number(r.version || 1), status: r.status,
  load_count: Number(r.load_count || 0), last_used_at: r.last_used_at || null,
  updated_by: r.updated_by || null, created_at: r.created_at, updated_at: r.updated_at,
} : null);

async function writeChunks(workspaceId, projectId, documentId, body, explicitChunks = null) {
  await q('DELETE FROM brain_chunks WHERE workspace_id = ? AND document_id = ?', [Number(workspaceId), Number(documentId)]);
  // Explicit chunks (Wave 6): a video-sourced document's chunks carry timestamp-range
  // locators its transcript segments define; the caller supplies them verbatim.
  const chunks = explicitChunks?.length ? explicitChunks : chunkText(body);
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    await q(`INSERT INTO brain_chunks (workspace_id, project_id, document_id, ordinal, heading, locator, text, token_count)
      VALUES (?,?,?,?,?,?,?,?)`,
      [Number(workspaceId), projectId ?? null, Number(documentId), i, c.heading, c.locator, c.text, c.token_count]);
  }
  return chunks.length;
}

export async function createDocument(workspaceId, {
  projectId = null, collection = 'knowledge', slug = null, title, description = null,
  bodyMd = '', summary = null, references = null, provenance = null,
  sourceType = null, sourceRef = null, externalId = null, updatedBy = null,
  sourceId = null, sourceModifiedAt = null, chunks = null, status = 'current',
} = {}) {
  const ws = Number(workspaceId);
  const body = String(bodyMd ?? '');
  const r = await q(`INSERT INTO brain_documents (workspace_id, project_id, collection, source_type, source_ref, external_id, slug, title, description, body_md, summary, references_json, provenance_json, content_hash, version, status, updated_by, source_id, source_modified_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)`,
    [ws, projectId ?? null, String(collection).slice(0, 40), sourceType, sourceRef, externalId,
     slug ? String(slug).slice(0, 160) : null, String(title || '').slice(0, 300), description ?? null, body,
     summary ?? null, references ? JSON.stringify(references) : null, provenance ? JSON.stringify(provenance) : null,
     sha(body), String(status || 'current').slice(0, 16), updatedBy,
     sourceId == null ? null : Number(sourceId), dt(sourceModifiedAt)]);
  const id = Number(r.insertId);
  // A quarantined document is a screening record only — it is never chunked/indexed.
  if (String(status || 'current') !== 'quarantined') await writeChunks(ws, projectId ?? null, id, body, chunks);
  // Phase A activation funnel: the workspace's first ingested file (first
  // occurrence stands; best-effort, never throws).
  await stampActivationEvent(ws, 'first_file');
  return getDocument(ws, { id });
}

// A revision is a new version of the same record — never a second document. The prior
// version's chunks are replaced; the load counter and last-used stamp carry over (the
// binder's usage history belongs to the procedure, not to one draft of it).
export async function updateDocument(workspaceId, id, { title, description, bodyMd, summary, references, provenance, updatedBy = null, sourceModifiedAt = undefined, chunks = null } = {}) {
  const ws = Number(workspaceId);
  const existing = await getDocument(ws, { id });
  if (!existing) return null;
  const body = bodyMd != null ? String(bodyMd) : (existing.body_md || '');
  await q(`UPDATE brain_documents SET title = ?, description = ?, body_md = ?, summary = ?, references_json = ?, provenance_json = ?, content_hash = ?, version = version + 1, updated_by = ?, source_modified_at = ? WHERE id = ? AND workspace_id = ?`,
    [title != null ? String(title).slice(0, 300) : existing.title,
     description !== undefined ? description : existing.description,
     body, summary !== undefined ? summary : existing.summary,
     references !== undefined ? (references ? JSON.stringify(references) : null) : (existing.references?.length ? JSON.stringify(existing.references) : null),
     provenance !== undefined ? (provenance ? JSON.stringify(provenance) : null) : (existing.provenance ? JSON.stringify(existing.provenance) : null),
     sha(body), updatedBy, sourceModifiedAt !== undefined ? dt(sourceModifiedAt) : dt(existing.source_modified_at), Number(id), ws]);
  await writeChunks(ws, existing.project_id, Number(id), body, chunks);
  return getDocument(ws, { id });
}

export async function getDocument(workspaceId, { id = null, slug = null, projectId = undefined, collection = null } = {}) {
  const ws = Number(workspaceId);
  let row = null;
  if (id != null) {
    const args = [Number(id), ws];
    let where = 'id = ? AND workspace_id = ?';
    if (projectId !== undefined) { where += ' AND project_id <=> ?'; args.push(projectId); }
    if (collection) { where += ' AND collection = ?'; args.push(collection); }
    row = await one(`SELECT * FROM brain_documents WHERE ${where}`, args);
  } else if (slug != null) {
    const args = [ws, String(slug)];
    let where = 'workspace_id = ? AND slug = ?';
    if (collection) { where += ' AND collection = ?'; args.push(String(collection)); }
    if (projectId !== undefined) { where += ' AND project_id <=> ?'; args.push(projectId); }
    row = await one(`SELECT * FROM brain_documents WHERE ${where} ORDER BY id DESC LIMIT 1`, args);
  }
  return docOut(row);
}

// Metadata listing — deliberately body-free: this is the shape the brief and the SOP
// index disclose (progressive disclosure, §3.1/§3.5). The body loads only through
// getDocument / the collection's own read path.
export async function listDocuments(workspaceId, { projectId = undefined, collection = null, status = 'current', limit = 100 } = {}) {
  const ws = Number(workspaceId);
  const args = [ws];
  let where = 'workspace_id = ?';
  if (status) { where += ' AND status = ?'; args.push(String(status)); }
  if (collection) { where += ' AND collection = ?'; args.push(String(collection)); }
  if (projectId !== undefined) { where += ' AND project_id <=> ?'; args.push(projectId); }
  const rows = await q(`SELECT * FROM brain_documents WHERE ${where} ORDER BY title, id LIMIT ?`, [...args, Math.min(500, Math.max(1, Number(limit) || 100))]);
  return rows.map((r) => docOut(r, { withBody: false }));
}

export async function getChunks(workspaceId, documentId) {
  const rows = await q('SELECT * FROM brain_chunks WHERE workspace_id = ? AND document_id = ? ORDER BY ordinal, id', [Number(workspaceId), Number(documentId)]);
  return rows.map((r) => ({ id: Number(r.id), document_id: Number(r.document_id), ordinal: Number(r.ordinal), heading: r.heading || null, locator: r.locator || null, text: r.text, token_count: Number(r.token_count || 0) }));
}

// The usage stamp: every governed load of a document counts (the curator lifecycle,
// §3.5 — an SOP's load counter and last-used time are what keep the binder weeded by
// proposal instead of by shredder).
export async function recordLoad(workspaceId, documentId) {
  await q('UPDATE brain_documents SET load_count = load_count + 1, last_used_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND workspace_id = ?',
    [Number(documentId), Number(workspaceId)]);
  return getDocument(workspaceId, { id: documentId });
}

export async function setDocumentStatus(workspaceId, id, status, { updatedBy = null } = {}) {
  const ws = Number(workspaceId);
  const existing = await getDocument(ws, { id });
  if (!existing) return null;
  await q('UPDATE brain_documents SET status = ?, updated_by = ? WHERE id = ? AND workspace_id = ?', [String(status).slice(0, 16), updatedBy, Number(id), ws]);
  return getDocument(ws, { id });
}

// Ranked-chunk retrieval with provenance — planted here so Wave 6's brain_search rides
// the same store. LIKE-ranked in this wave (the index generalises in Wave 6); every hit
// carries its document title + collection so a citing AI can name its source.
export async function searchChunks(workspaceId, { projectId = undefined, query = '', collection = null, limit = 10 } = {}) {
  const ws = Number(workspaceId);
  const terms = String(query || '').split(/\s+/).filter((t) => t.length >= 3).slice(0, 6);
  if (!terms.length) return [];
  const args = [ws];
  let where = 'c.workspace_id = ?';
  if (projectId !== undefined) { where += ' AND c.project_id <=> ?'; args.push(projectId); }
  if (collection) { where += ' AND d.collection = ?'; args.push(String(collection)); }
  const likes = terms.map(() => 'c.text LIKE ?').join(' OR ');
  for (const t of terms) args.push(`%${t}%`);
  const rows = await q(`SELECT c.*, d.title AS doc_title, d.collection AS doc_collection, d.slug AS doc_slug
    FROM brain_chunks c JOIN brain_documents d ON d.id = c.document_id AND d.workspace_id = c.workspace_id
    WHERE ${where} AND (${likes}) ORDER BY c.id DESC LIMIT ?`, [...args, Math.min(50, Math.max(1, Number(limit) || 10))]);
  return rows.map((r) => ({
    chunk_id: Number(r.id), document_id: Number(r.document_id), ordinal: Number(r.ordinal),
    heading: r.heading || null, locator: r.locator || null, text: r.text, token_count: Number(r.token_count || 0),
    document: { title: r.doc_title, collection: r.doc_collection, slug: r.doc_slug || null },
  }));
}
