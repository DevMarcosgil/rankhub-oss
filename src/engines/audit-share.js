// Public read-only Site Audit link (lane S1). Pattern of src/field/share.js with the hardening the brief asks for:
//   - the token is shown once, at creation; only its SHA-256 is stored (audit_share_links.token_hash), plus the last 6
//     characters as a hint for the owner's list, so a database read never yields a working link
//   - one live link per project; creating a new one revokes the old, and the owner can revoke without replacing
//   - the request-log redactor masks /share/site-audit/<token> (src/app.js PUBLIC_TOKEN_PATH)
//   - the page behind it is read-only: it reads stored crawl rows, makes no request and spends nothing
import crypto from 'node:crypto';
import { hashToken } from '../util/token-hash.js';
import { q, one } from '../db.js';

export const SHARE_PREFIX = '/share/site-audit/';
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const newAuditToken = () => crypto.randomBytes(32).toString('base64url');
export { hashToken }; // the shared helper (src/util/token-hash.js)

export async function activeAuditShare(workspaceId, projectId) {
  return one('SELECT id, token_hint, created_at, views, last_viewed_at FROM audit_share_links WHERE workspace_id = ? AND project_id = ? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1', [workspaceId, projectId]);
}

// Returns the plain token exactly once.
export async function createAuditShare(workspaceId, projectId, userId = null) {
  await q('UPDATE audit_share_links SET revoked_at = NOW() WHERE workspace_id = ? AND project_id = ? AND revoked_at IS NULL', [workspaceId, projectId]);
  const token = newAuditToken();
  const r = await q('INSERT INTO audit_share_links (workspace_id, project_id, token_hash, token_hint, created_by) VALUES (?, ?, ?, ?, ?)', [workspaceId, projectId, hashToken(token), token.slice(-6), userId]);
  return { id: r.insertId, token, path: `${SHARE_PREFIX}${token}` };
}

export async function revokeAuditShare(workspaceId, projectId) {
  const r = await q('UPDATE audit_share_links SET revoked_at = NOW() WHERE workspace_id = ? AND project_id = ? AND revoked_at IS NULL', [workspaceId, projectId]);
  return r.affectedRows;
}

// Public lookup. Unknown, malformed or revoked tokens all answer null, so the caller answers one identical 404.
export async function resolveAuditShare(token, { count = true } = {}) {
  const t = String(token || '');
  if (!TOKEN.test(t)) return null;
  const row = await one('SELECT id, workspace_id, project_id FROM audit_share_links WHERE token_hash = ? AND workspace_id IS NOT NULL AND project_id IS NOT NULL AND revoked_at IS NULL', [hashToken(t)]);
  if (!row) return null;
  if (count) await q('UPDATE audit_share_links SET views = views + 1, last_viewed_at = NOW() WHERE id = ? AND workspace_id = ? AND project_id = ?', [row.id, row.workspace_id, row.project_id]);
  return row;
}
