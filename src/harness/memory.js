// Harness Wave 2 — AI working memory (spec §3.4 + the memory write charter, Appendix B #9).
// A working note is an episodic Markdown record scoped to a project (optionally a job/contact).
// The charter is enforced HERE, not left to the writing AI's judgment:
//   (1) working note      — self-writable, snapshot-first: every edit writes an immutable revision
//                           of the PRIOR content before the new content lands; restore creates a
//                           NEW revision from a snapshot (history is never rewritten); a malformed
//                           edit leaves the prior revision current.
//   (2) durable knowledge — a procedure/rule is refused here and routed as a proposal (Wave 3 queue
//                           does not exist yet, so the refusal names the route honestly).
//   (3) canonical record  — jobs/invoices/contacts/payments are NEVER memory writes; refused.
//   (4) secret-bearing   — credential-shaped content is refused at the boundary.
// The brief-facing digest carries a hard size budget (DIGEST_MAX): notes are rewritten and
// tightened, never appended forever.

import { q, one } from '../db.js';

export const DIGEST_MAX = 600;
export const BODY_MAX = 20000;
const SECRET_RX = /(sk-[a-z0-9]{16,}|api[_-]?key\s*[:=]\s*\S+|password\s*[:=]\s*\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[a-z0-9]{20,}|AKIA[0-9A-Z]{16})/i;
const CANONICAL_RX = /\b(update|set|change|edit|modify|delete)\b[^.]{0,60}\b(job|invoice|contact|payment|estimate)\b/i;

export function classifyMemoryWrite({ kind, body }) {
  const text = String(body || '');
  if (SECRET_RX.test(text)) return { ok: false, code: 'secret_refused', message: 'Secret-bearing content is refused at the memory boundary and was not stored.' };
  if (kind === 'durable') return { ok: false, code: 'durable_proposal_only', message: 'Durable knowledge (a procedure or rule) is never written live by an AI: submit it as a proposal for the owner approval queue instead.' };
  if (kind === 'canonical') return { ok: false, code: 'canonical_refused', message: 'Canonical business records change only through their domain tools, never by editing a memory note.' };
  if (CANONICAL_RX.test(text)) return { ok: false, code: 'canonical_refused', message: 'This note reads as an instruction to mutate a canonical record (job/invoice/contact/payment). Records change through their domain tools, never through memory.' };
  return { ok: true, kind: 'working' };
}

export const digestOf = (body) => String(body || '').replace(/\s+/g, ' ').trim().slice(0, DIGEST_MAX);

export async function listNotes(workspaceId, projectId) {
  return q('SELECT id, title, digest, current_revision, scope_kind, scope_id, updated_at FROM harness_memory_notes WHERE workspace_id = ? AND project_id = ? ORDER BY updated_at DESC',
    [Number(workspaceId), Number(projectId)]);
}
export async function getNote(workspaceId, projectId, noteId) {
  const r = await one('SELECT * FROM harness_memory_notes WHERE workspace_id = ? AND project_id = ? AND id = ?', [Number(workspaceId), Number(projectId), Number(noteId)]);
  return r || null;
}

export async function updateNote(workspaceId, projectId, { noteId = null, title = 'Working notes', body, kind = 'working', scopeKind = 'project', scopeId = null }) {
  if (typeof body !== 'string' || !body.trim()) throw Object.assign(new Error('malformed edit: body must be non-empty Markdown text'), { code: 'malformed_edit' });
  if (body.length > BODY_MAX) throw Object.assign(new Error(`malformed edit: body exceeds the ${BODY_MAX}-character working-note budget — tighten, don't append`), { code: 'malformed_edit' });
  const cls = classifyMemoryWrite({ kind, body });
  if (!cls.ok) throw Object.assign(new Error(cls.message), { code: cls.code });
  const digest = digestOf(body);
  if (noteId) {
    const note = await getNote(workspaceId, projectId, noteId);
    if (!note) return null;
    // Snapshot-first: the prior content becomes an immutable revision BEFORE the edit lands.
    await q('INSERT IGNORE INTO harness_memory_revisions (workspace_id, note_id, revision, body_md, digest, source) VALUES (?,?,?,?,?,?)',
      [Number(workspaceId), note.id, Number(note.current_revision), note.body_md, note.digest, 'snapshot']);
    const next = Number(note.current_revision) + 1;
    await q('UPDATE harness_memory_notes SET body_md = ?, digest = ?, title = ?, current_revision = ? WHERE workspace_id = ? AND project_id = ? AND id = ?',
      [body, digest, String(title || note.title).slice(0, 190), next, Number(workspaceId), Number(projectId), note.id]);
    await q('INSERT INTO harness_memory_revisions (workspace_id, note_id, revision, body_md, digest, source) VALUES (?,?,?,?,?,?)',
      [Number(workspaceId), note.id, next, body, digest, 'edit']);
    return getNote(workspaceId, projectId, note.id);
  }
  const r = await q('INSERT INTO harness_memory_notes (workspace_id, project_id, scope_kind, scope_id, title, body_md, digest, current_revision) VALUES (?,?,?,?,?,?,?,1)',
    [Number(workspaceId), Number(projectId), scopeKind, scopeId, String(title).slice(0, 190), body, digest]);
  const id = Number(r.insertId);
  await q('INSERT INTO harness_memory_revisions (workspace_id, note_id, revision, body_md, digest, source) VALUES (?,?,?,?,?,?)',
    [Number(workspaceId), id, 1, body, digest, 'create']);
  return getNote(workspaceId, projectId, id);
}

// Restore never rewrites history: it creates a NEW revision whose content is the chosen snapshot.
export async function restoreNote(workspaceId, projectId, noteId, revision) {
  const note = await getNote(workspaceId, projectId, noteId);
  if (!note) return null;
  const snap = await one('SELECT * FROM harness_memory_revisions WHERE workspace_id = ? AND note_id = ? AND revision = ?', [Number(workspaceId), note.id, Number(revision)]);
  if (!snap) throw Object.assign(new Error('no such revision snapshot'), { code: 'revision_not_found' });
  await q('INSERT IGNORE INTO harness_memory_revisions (workspace_id, note_id, revision, body_md, digest, source) VALUES (?,?,?,?,?,?)',
    [Number(workspaceId), note.id, Number(note.current_revision), note.body_md, note.digest, 'snapshot']);
  const next = Number(note.current_revision) + 1;
  await q('UPDATE harness_memory_notes SET body_md = ?, digest = ?, current_revision = ? WHERE workspace_id = ? AND project_id = ? AND id = ?',
    [snap.body_md, snap.digest, next, Number(workspaceId), Number(projectId), note.id]);
  await q('INSERT INTO harness_memory_revisions (workspace_id, note_id, revision, body_md, digest, source) VALUES (?,?,?,?,?,?)',
    [Number(workspaceId), note.id, next, snap.body_md, snap.digest, 'restore']);
  return getNote(workspaceId, projectId, note.id);
}

export async function briefDigest(workspaceId, projectId) {
  const notes = await listNotes(workspaceId, projectId);
  return { available: true, entries: notes.slice(0, 3).map((n) => ({ id: Number(n.id), title: n.title, digest: n.digest, revision: Number(n.current_revision), truncated: n.digest.length >= DIGEST_MAX })) };
}
