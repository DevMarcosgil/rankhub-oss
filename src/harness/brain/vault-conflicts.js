// Brain Vault Sync — persisted conflict inbox (G-17, flag BRAIN_VAULT_SYNC,
// default off; needs HARNESS_BRAIN).
//
// Phase 2's push (vault-sync.js) returns conflicts in its response only:
// if the device drops that response, the conflict — and the device's pushed
// body — are gone server-side, and there is no resolution path. This module
// persists every push conflict the tool handler sees (the handler holds the
// pushed bodies), lists them for the owner, and resolves them:
//   keep_server — the server copy stands; the row closes, nothing is written.
//   keep_device — the preserved pushed body applies as a NEW document
//     version, but only if the server hash still matches the hash recorded
//     when the conflict was filed. If the server moved again, the row stays
//     open with its server hash refreshed — it re-conflicts, never overwrites.
// Scoping mirrors the vault itself: workspace_id + project_id with the same
// null-safe <=> match, everywhere.
import crypto from 'node:crypto';
import { q, one } from '../../db.js';
import { parseVaultFile } from './vault.js';
import { getDocument, updateDocument } from './documents.js';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

const out = (r) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id),
  project_id: r.project_id == null ? null : Number(r.project_id),
  document_id: r.document_id == null ? null : Number(r.document_id),
  path: r.path || '', reason: r.reason || '',
  base_content_hash: r.base_content_hash || null,
  server_content_hash: r.server_content_hash || null,
  pushed_content_hash: r.pushed_content_hash || null,
  pushed_body_md: r.pushed_body_md ?? null,
  status: r.status, resolution: r.resolution || null,
  resolved_by: r.resolved_by || null, resolved_at: r.resolved_at || null,
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

// Record the conflicts from one pushDocuments() result. `files` are the raw
// pushed candidates ([{ path, content, base_content_hash }]) — the only place
// the pushed bodies exist. A conflict already open for the same document +
// path + pushed hash is returned as-is, never duplicated.
export async function recordConflicts(workspaceId, { projectId = null, conflicts = [], files = [] } = {}) {
  const ws = Number(workspaceId);
  const pid = projectId == null ? null : Number(projectId);
  const byPath = new Map((Array.isArray(files) ? files : []).map((f) => [String(f?.path || ''), f]));
  const recorded = [];
  for (const c of Array.isArray(conflicts) ? conflicts : []) {
    const cand = byPath.get(String(c?.path || ''));
    const body = cand ? parseVaultFile(String(cand.content ?? '')).body_md : null;
    const pushedHash = c?.pushed_content_hash || (body != null ? sha(body) : null);
    const docId = c?.document_id == null ? null : Number(c.document_id);
    const existing = await one(
      `SELECT * FROM brain_vault_conflicts WHERE workspace_id = ? AND project_id <=> ? AND document_id <=> ? AND path = ? AND pushed_content_hash <=> ? AND status = 'open' LIMIT 1`,
      [ws, pid, docId, String(c?.path || ''), pushedHash]);
    if (existing) { recorded.push(out(existing)); continue; }
    const r = await q(
      `INSERT INTO brain_vault_conflicts (workspace_id, project_id, document_id, path, reason, base_content_hash, server_content_hash, pushed_content_hash, pushed_body_md)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [ws, pid, docId, String(c?.path || '').slice(0, 512), String(c?.reason || '').slice(0, 40),
       cand?.base_content_hash != null ? String(cand.base_content_hash) : null,
       c?.server?.content_hash != null ? String(c.server.content_hash) : null,
       pushedHash, body]);
    recorded.push(out(await one('SELECT * FROM brain_vault_conflicts WHERE id = ? AND workspace_id = ?', [Number(r.insertId), ws])));
  }
  return recorded;
}

export async function listConflicts(workspaceId, { projectId = undefined, status = 'open', limit = 100 } = {}) {
  const ws = Number(workspaceId);
  const args = [ws];
  let where = 'workspace_id = ?';
  if (status) { where += ' AND status = ?'; args.push(String(status)); }
  if (projectId !== undefined) { where += ' AND project_id <=> ?'; args.push(projectId == null ? null : Number(projectId)); }
  const rows = await q(`SELECT * FROM brain_vault_conflicts WHERE ${where} ORDER BY id DESC LIMIT ?`,
    [...args, Math.min(500, Math.max(1, Number(limit) || 100))]);
  return rows.map(out);
}

export async function countOpenConflicts(workspaceId, { projectId = undefined } = {}) {
  const ws = Number(workspaceId);
  const args = [ws];
  let where = "workspace_id = ? AND status = 'open'";
  if (projectId !== undefined) { where += ' AND project_id <=> ?'; args.push(projectId == null ? null : Number(projectId)); }
  const row = await one(`SELECT COUNT(*) AS n FROM brain_vault_conflicts WHERE ${where}`, args);
  return Number(row?.n || 0);
}

export async function getConflict(workspaceId, id, { projectId = undefined } = {}) {
  const args = [Number(id), Number(workspaceId)];
  let where = 'id = ? AND workspace_id = ?';
  if (projectId !== undefined) { where += ' AND project_id <=> ?'; args.push(projectId == null ? null : Number(projectId)); }
  return out(await one(`SELECT * FROM brain_vault_conflicts WHERE ${where}`, args));
}

// Resolve one open conflict. Returns { conflict, resolved, re_conflict?,
// document? } — a missing/foreign/already-resolved row returns null from the
// scoped load (already-resolved returns the row with resolved:false).
export async function resolveConflict(workspaceId, id, { projectId = undefined, resolution, resolvedBy = null } = {}) {
  const ws = Number(workspaceId);
  if (!['keep_server', 'keep_device'].includes(resolution)) {
    throw Object.assign(new Error(`unknown resolution '${resolution}' — use keep_server or keep_device`), { code: 'bad_resolution' });
  }
  const row = await getConflict(ws, id, { projectId });
  if (!row) return null;
  if (row.status !== 'open') return { conflict: row, resolved: false };
  if (resolution === 'keep_server') {
    await q(`UPDATE brain_vault_conflicts SET status = 'resolved', resolution = 'keep_server', resolved_by = ?, resolved_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND workspace_id = ? AND status = 'open'`,
      [resolvedBy ? String(resolvedBy).slice(0, 120) : null, row.id, ws]);
    return { conflict: await getConflict(ws, row.id, { projectId }), resolved: true };
  }
  // keep_device: the preserved body lands only over the exact server state
  // the conflict was filed against.
  if (row.document_id == null) return { conflict: row, resolved: false, re_conflict: true, reason: 'no_document' };
  const doc = await getDocument(ws, { id: row.document_id, projectId: row.project_id });
  if (!doc || doc.status !== 'current') return { conflict: row, resolved: false, re_conflict: true, reason: 'target_not_current' };
  if (String(doc.content_hash || '') !== String(row.server_content_hash || '')) {
    await q('UPDATE brain_vault_conflicts SET server_content_hash = ? WHERE id = ? AND workspace_id = ? AND status = \'open\'',
      [doc.content_hash || null, row.id, ws]);
    return { conflict: await getConflict(ws, row.id, { projectId }), resolved: false, re_conflict: true, reason: 'server_changed' };
  }
  const updated = await updateDocument(ws, doc.id, { bodyMd: row.pushed_body_md ?? '', updatedBy: resolvedBy ? String(resolvedBy).slice(0, 120) : 'vault-conflict-resolution' });
  await q(`UPDATE brain_vault_conflicts SET status = 'resolved', resolution = 'keep_device', resolved_by = ?, resolved_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND workspace_id = ? AND status = 'open'`,
    [resolvedBy ? String(resolvedBy).slice(0, 120) : null, row.id, ws]);
  return { conflict: await getConflict(ws, row.id, { projectId }), resolved: true, document: updated };
}
