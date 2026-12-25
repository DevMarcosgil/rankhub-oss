// src/field/share.js
// Share links for field photos (table level only; lane 5 builds the public pages on top). Kinds: gallery (a fixed
// set of photo_ids), timeline / guest / showcase (live: every non-trashed photo of the job, or photo_ids when the
// link has no job). A token is 32 hex chars; readShareLink() is public (no scope) and returns null for an unknown,
// revoked or expired token, so the caller answers 404.
// Hashed tokens (migration 253): a gallery / timeline / guest link stores only the SHA-256 of its token
// (token_hash) plus the last 6 characters (token_hint); the token is returned once, when the link is made, and the
// owner's list shows the hint, not a working link. A showcase link is public by design (it is listed on /showcase and
// embedded on the customer's own website), so it also keeps its token to build those addresses.
import { q, one } from '../db.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { requireJobAccess, requirePhotoAccess, visibleJobIds, canSeeJob } from './job-access.js'; // BUG-002
import { logPhotoEvent } from './photos.js';

export const SHARE_KINDS = ['gallery', 'timeline', 'guest', 'showcase'];
const TOKEN = /^[a-f0-9]{32}$/;
const bool = v => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
const jsonOf = v => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
export const newToken = newHexToken;
// token_hash never leaves this module; token is null for every kind except showcase (see above).
const out = r => { if (!r) return r; const { token_hash: _h, ...rest } = r; return { ...rest, photo_ids: jsonOf(r.photo_ids), allow_upload: !!r.allow_upload, allow_comment: !!r.allow_comment, views: Number(r.views || 0) }; };

export async function createShareLink(scope, { kind, job_id, title, photo_ids, allow_upload = false, allow_comment = false, expires_at, created_by } = {}) {
  const k = String(kind ?? '').trim().toLowerCase();
  if (!SHARE_KINDS.includes(k)) fail(400, `Kind must be one of: ${SHARE_KINDS.join(', ')}`);
  const ids = photo_ids == null || photo_ids === '' ? null : [...new Set([].concat(typeof photo_ids === 'string' ? (jsonOf(photo_ids) ?? photo_ids.split(',')) : photo_ids).map(x => idOf(String(x).trim(), 'Photo')))];
  if (k === 'gallery' && !ids?.length) fail(400, 'A gallery link needs photo_ids');
  let exp = null;
  if (expires_at != null && expires_at !== '') {
    const t = new Date(expires_at);
    if (Number.isNaN(t.getTime())) fail(400, 'Expires at must be a date and time');
    exp = t;
  }
  return tx(async db => {
    let jobId = null;
    if (job_id) {
      const job = await db.get('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(job_id, 'Job'), scope.workspaceId, scope.projectId]);
      if (!job) fail(404, 'Job not found');
      await requireJobAccess(scope, job.id); // BUG-002: assigned-only roles
      jobId = job.id;
    }
    if (!jobId && !ids?.length) fail(400, 'A share link needs a job or photo_ids');
    if (ids?.length) {
      const n = await db.get(`SELECT COUNT(*) AS n FROM field_photos WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
      if (Number(n.n) !== ids.length) fail(404, 'Photo not found');
      for (const id of ids) await requirePhotoAccess(scope, id); // r11: assigned-only roles
    }
    const token = newToken();
    const r = await db.run(`INSERT INTO field_share_links (workspace_id, project_id, job_id, kind, token, token_hash, token_hint, title, photo_ids, allow_upload, allow_comment, expires_at, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, jobId, k, k === 'showcase' ? token : null, hashToken(token), tokenHint(token), str(title, { max: 160, label: 'Title' }), ids ? JSON.stringify(ids) : null,
      bool(allow_upload) ? 1 : 0, bool(allow_comment) ? 1 : 0, exp, created_by == null || created_by === '' ? (scope.userId ?? null) : idOf(created_by, 'User')]);
    await logPhotoEvent(db, scope, jobId, 'photo', `Share link made (${k})`);
    // The one time the token is returned for a gallery / timeline / guest link.
    return { ...out(await db.get('SELECT * FROM field_share_links WHERE id=? AND workspace_id=? AND project_id=?', [r.insertId, scope.workspaceId, scope.projectId])), token };
  });
}

// Public: no scope. null when the token is unknown, revoked or expired.
export async function readShareLink(token) {
  const t = String(token ?? '');
  if (!TOKEN.test(t)) return null;
  const row = out(await one('SELECT * FROM field_share_links WHERE token_hash=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())', [hashToken(t)]));
  return row ? { ...row, token: t } : null; // the visitor's own token, so the pages can build their /g/<token>/... addresses
}

export async function listShareLinks(scope, { job_id } = {}) {
  const args = [scope.workspaceId, scope.projectId];
  let where = 'workspace_id=? AND project_id=?';
  if (job_id != null && job_id !== '') { where += ' AND job_id=?'; args.push(idOf(job_id, 'Job')); }
  // r11: an assigned-only role lists links on its jobs, plus job-less links it made itself (a link carries a live token).
  const vis = await visibleJobIds(scope);
  if (vis) { const list = [...vis]; where += ` AND ((job_id IS NULL AND created_by=?)${list.length ? ` OR job_id IN (${list.map(() => '?').join(',')})` : ''})`; args.push(scope.userId, ...list); }
  return (await q(`SELECT * FROM field_share_links WHERE ${where} ORDER BY id DESC LIMIT 500`, args)).map(out);
}

export async function revokeShareLink(scope, { id } = {}) {
  const link = await one('SELECT job_id, created_by FROM field_share_links WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Share link'), scope.workspaceId, scope.projectId]);
  if (link && (await visibleJobIds(scope)) && (link.job_id != null ? !(await canSeeJob(scope, link.job_id)) : Number(link.created_by) !== Number(scope.userId))) fail(404, 'Share link not found'); // r11
  const r = await q('UPDATE field_share_links SET revoked_at=COALESCE(revoked_at, NOW()) WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Share link'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Share link not found');
  return { id: Number(id) };
}

export async function bumpViews(token) {
  const t = String(token ?? '');
  if (!TOKEN.test(t)) return;
  await q('UPDATE field_share_links SET views=views+1 WHERE token_hash=?', [hashToken(t)]);
}

// The photos a link shows, oldest first (a timeline reads forward). No blobs, no addresses.
export async function photosForLink(link) {
  if (!link) return [];
  const ids = link.photo_ids || [];
  const live = link.kind !== 'gallery' && link.job_id;
  const rows = live
    ? await q('SELECT id, caption, stage, kind, taken_at FROM field_photos WHERE workspace_id=? AND project_id=? AND job_id=? AND deleted_at IS NULL ORDER BY taken_at, id LIMIT 1000', [link.workspace_id, link.project_id, link.job_id])
    : ids.length ? await q(`SELECT id, caption, stage, kind, taken_at FROM field_photos WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND id IN (${ids.map(() => '?').join(',')}) ORDER BY taken_at, id`, [link.workspace_id, link.project_id, ...ids]) : [];
  return rows;
}
