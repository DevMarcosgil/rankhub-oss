// Read-only share links (gap lane 2): a 48-char random token maps to one object of one workspace.
// kinds: 'list' (keyword_lists.id, Strategy Builder) and 'maprank' (projects.id, Map Rank Tracker).
// A link is revocable; a revoked token answers 404. Nothing behind a token can write or spend.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { hashToken, tokenHint } from '../util/token-hash.js';

// Hashed tokens (migration 253): engine_share_links keeps only token_hash (SHA-256) and token_hint (last 6 characters).
// The address is returned once, by createShare / renewShare, and is never stored. Pressing Share when a link is already
// live returns that link without a token (the one already sent keeps working); renewShare replaces it.

export const SHARE_KINDS = { list: '/share/list/', maprank: '/share/map-rank/' };

export function newShareToken() {
  return crypto.randomBytes(36).toString('base64url').slice(0, 48);
}

export async function activeShare(workspaceId, kind, refId) {
  return one('SELECT id, token_hint, created_at FROM engine_share_links WHERE workspace_id = ? AND kind = ? AND ref_id = ? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1', [workspaceId, kind, refId]);
}

// Reuses the live token when there is one, so pressing Share twice never breaks a link already sent.
export async function createShare(workspaceId, kind, refId, userId = null) {
  if (!SHARE_KINDS[kind]) throw new Error(`unknown share kind ${kind}`);
  const cur = await activeShare(workspaceId, kind, refId);
  if (cur) return { ...cur, token: null };
  const token = newShareToken();
  const r = await q('INSERT INTO engine_share_links (workspace_id, kind, ref_id, token, token_hash, token_hint, created_by) VALUES (?, ?, ?, NULL, ?, ?, ?)', [workspaceId, kind, refId, hashToken(token), tokenHint(token), userId]);
  return { id: r.insertId, token, token_hint: tokenHint(token), created_at: new Date() };
}

// A lost address is replaced, not looked up: the old link is turned off and the new token is returned once.
export async function renewShare(workspaceId, kind, refId, userId = null) {
  await revokeShare(workspaceId, kind, refId);
  return createShare(workspaceId, kind, refId, userId);
}

// True when `token` is the live link of this exact object: lets a page echo a just-made address safely.
export async function isLiveShare(workspaceId, kind, refId, token) {
  const s = await resolveShare(kind, token);
  return !!s && Number(s.workspace_id) === Number(workspaceId) && Number(s.ref_id) === Number(refId);
}

export async function revokeShare(workspaceId, kind, refId) {
  const r = await q('UPDATE engine_share_links SET revoked_at = NOW() WHERE workspace_id = ? AND kind = ? AND ref_id = ? AND revoked_at IS NULL', [workspaceId, kind, refId]);
  return r.affectedRows;
}

export async function resolveShare(kind, token) {
  const t = String(token || '');
  if (!/^[A-Za-z0-9_-]{48}$/.test(t)) return null;
  return one('SELECT id, workspace_id, kind, ref_id, created_at FROM engine_share_links WHERE kind = ? AND token_hash = ? AND revoked_at IS NULL', [kind, hashToken(t)]);
}

export function sharePath(kind, token) {
  return `${SHARE_KINDS[kind]}${token}`;
}
