// Outside-reviewer approval links (GHL parity W7.4 D-A5-005, Batch S). A client who is not a user opens one link,
// optionally unlocks it with the password the owner set, and approves, rejects or proposes a new time for the posts
// on it. Only the token's SHA-256 is stored; the raw token is shown once at creation. Behind CRM_SOCIAL_APPROVAL_LINKS.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { fail } from '../crm/store.js';
import { hashToken } from '../util/token-hash.js';
import { hashPassword, verifyPassword } from '../auth.js';
import * as planner from './planner.js';

const on = () => config.crm?.socialApprovalLinks === true;
export async function createApprovalLink(scope, input) {
  if (!on()) fail(404, 'Approval links are not turned on for this install.');
  const ids = (Array.isArray(input.post_ids) ? input.post_ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100);
  if (!ids.length) fail(400, 'Pick at least one post');
  const found = await q(`SELECT id FROM social_posts WHERE project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.projectId, ...ids]); // social_posts has no workspace_id; the project is the scope
  if (found.length !== ids.length) fail(400, 'One of those posts is not in this project');
  const days = Math.min(90, Math.max(1, Number(input.days || 14)));
  const token = crypto.randomBytes(24).toString('base64url');
  const expires = new Date(Date.now() + days * 86400000);
  const r = await q('INSERT INTO social_approval_links (workspace_id, project_id, token_hash, password_hash, post_ids, expires_at, created_by) VALUES (?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, hashToken(token), input.password ? hashPassword(String(input.password)) : null, JSON.stringify(ids), expires, scope.userId ?? null]);
  return { id: Number(r.insertId), token, url: `${config.appUrl}/social/approve/${token}`, expires_at: expires.toISOString() };
}
export async function listApprovalLinks(scope) {
  if (!on()) return [];
  return q('SELECT id, post_ids, expires_at, revoked_at, created_at FROM social_approval_links WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
}
export async function revokeApprovalLink(scope, id) {
  if (!on()) fail(404, 'Approval links are not turned on for this install.');
  const r = await q('UPDATE social_approval_links SET revoked_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Link not found');
  return { ok: true };
}
export async function linkByToken(token) {
  if (!on()) return null;
  const row = await one('SELECT * FROM social_approval_links WHERE token_hash=? AND revoked_at IS NULL', [hashToken(String(token || ''))]);
  if (!row || new Date(row.expires_at).getTime() < Date.now()) return null;
  return row;
}
const idsOf = (link) => { if (Array.isArray(link.post_ids)) return link.post_ids.map(Number); try { return JSON.parse(link.post_ids || '[]').map(Number); } catch { return []; } };
export async function linkPosts(link) {
  const ids = idsOf(link);
  if (!ids.length) return [];
  return q(`SELECT id, channel, body, media_url, planned_at, approval_status, status FROM social_posts WHERE project_id=? AND id IN (${ids.map(() => '?').join(',')}) ORDER BY planned_at IS NULL, planned_at, id`, [link.project_id, ...ids]);
}
// The reviewer's three answers. Approve/reject go through the planner's own functions, so caps and state rules are
// the planner's, not a second copy. Proposing a new time moves planned_at and keeps the post pending.
export async function decide(link, input, { password = '', passwordOk = false } = {}) {
  if (link.password_hash && !passwordOk && !verifyPassword(String(password), link.password_hash)) fail(401, 'That password is not right');
  const scope = { workspaceId: link.workspace_id, projectId: link.project_id, userId: null };
  const postId = Number(input.post_id);
  if (!idsOf(link).includes(postId)) fail(404, 'That post is not on this link');
  if (input.action === 'approve') return planner.approve(scope, postId, { allowOverCap: false });
  if (input.action === 'reject') return planner.reject(scope, postId, String(input.reason || 'Rejected by the reviewer').slice(0, 300));
  if (input.action === 'propose') {
    const when = new Date(String(input.when || ''));
    if (Number.isNaN(when.getTime())) fail(400, 'Use a valid date and time');
    const r = await q("UPDATE social_posts SET planned_at=? WHERE id=? AND project_id=? AND approval_status='pending'", [when, postId, link.project_id]);
    if (!r.affectedRows) fail(409, 'This post was already decided');
    return { id: postId, proposed: when.toISOString() };
  }
  fail(400, 'Choose approve, reject or propose');
}
