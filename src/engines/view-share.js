// Public read-only links to a stored snapshot of any report or tool view (SEO lane S4, migration 252, table
// view_share_links). Pattern of src/engines/audit-share.js, hardened for several links per object:
//   - the token is shown once, at creation; only its SHA-256 is stored, plus the last 6 characters as a hint
//   - every link expires (7 to 365 days, default 30) and can be revoked on its own
//   - the page behind it reads one stored row. It runs no tool, makes no request and spends nothing, so it can only
//     ever show cached data the owner already saw
//   - /share/view/<token> is masked in the request log (src/app.js PUBLIC_TOKEN_PATH)
// Unknown, malformed, expired and revoked tokens all answer null, so the caller sends one identical 404.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { hashToken } from '../util/token-hash.js';

export const VIEW_SHARE_PREFIX = '/share/view/';
export const DEFAULT_DAYS = 30;
export const MAX_DAYS = 365;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

// Toolkits whose tool pages may be shared. Business apps (CRM, Field, Books, Property, Concierge) hold customer and
// money data behind per-role permissions, and Reports/Apps/Assets hold the workspace's own links and internals, so
// none of those can be turned into a public link. A report (kind 'report') may contain CRM widgets; the caller applies
// the report's own money.view rule.
export const SHAREABLE_TOOLKITS = new Set(['seo', 'ai', 'traffic', 'local', 'content', 'ads', 'pr', 'social']);
export const OWNER_ONLY_TOOLS = new Set(['local/gbp-audit', 'pr/contact-search', 'pr/media-lists']);
export const shareableTool = (key) => {
  const [toolkit] = String(key).split('/');
  return SHAREABLE_TOOLKITS.has(toolkit) && !OWNER_ONLY_TOOLS.has(key);
};

export const newViewToken = () => crypto.randomBytes(32).toString('base64url');
export const hashViewToken = hashToken; // the shared helper (src/util/token-hash.js)
export const clampDays = (n) => { const d = Math.floor(Number(n)); return Number.isFinite(d) && d >= 1 ? Math.min(d, MAX_DAYS) : DEFAULT_DAYS; };

export async function createViewShare({ workspaceId, projectId = null, kind, ref, title, doc, userId = null, days = DEFAULT_DAYS }) {
  if (!['report', 'tool'].includes(kind)) throw new Error(`unknown share kind ${kind}`);
  const token = newViewToken();
  const r = await q(
    'INSERT INTO view_share_links (workspace_id, project_id, kind, ref, title, token_hash, token_hint, snapshot, expires_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? DAY), ?)',
    [workspaceId, projectId, kind, String(ref).slice(0, 190), String(title).slice(0, 190), hashViewToken(token), token.slice(-6), JSON.stringify(doc), clampDays(days), userId],
  );
  const row = await one('SELECT expires_at FROM view_share_links WHERE id = ? AND workspace_id = ?', [r.insertId, workspaceId]);
  return { id: r.insertId, token, path: `${VIEW_SHARE_PREFIX}${token}`, expiresAt: row?.expires_at || null };
}

// The owner's list: no snapshot, no token. status is derived in SQL so it uses the database clock the expiry was set with.
export async function listViewShares(workspaceId, { limit = 50 } = {}) {
  return q(
    `SELECT id, project_id, kind, ref, title, token_hint, created_at, expires_at, revoked_at, views, last_viewed_at,
            CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at <= NOW() THEN 'expired' ELSE 'active' END AS status
       FROM view_share_links WHERE workspace_id = ? ORDER BY id DESC LIMIT ${Math.max(1, Math.min(200, Number(limit) || 50))}`,
    [workspaceId],
  );
}

export async function revokeViewShare(workspaceId, id) {
  const r = await q('UPDATE view_share_links SET revoked_at = NOW() WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL', [Number(id), workspaceId]);
  return r.affectedRows;
}

export async function resolveViewShare(token, { count = true } = {}) {
  const t = String(token || '');
  if (!TOKEN.test(t)) return null;
  const row = await one(
    'SELECT id, workspace_id, project_id, kind, ref, title, snapshot, created_at, expires_at FROM view_share_links WHERE token_hash = ? AND workspace_id IS NOT NULL AND revoked_at IS NULL AND expires_at > NOW()',
    [hashViewToken(t)],
  );
  if (!row) return null;
  let doc;
  try { doc = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot; } catch { return null; }
  if (!doc || !Array.isArray(doc.sections)) return null;
  if (count) await q('UPDATE view_share_links SET views = views + 1, last_viewed_at = NOW() WHERE id = ? AND workspace_id = ?', [row.id, row.workspace_id]);
  return { id: row.id, workspaceId: row.workspace_id, kind: row.kind, ref: row.ref, title: row.title, createdAt: row.created_at, expiresAt: row.expires_at, doc };
}
