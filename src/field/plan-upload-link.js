// src/field/plan-upload-link.js - the plan upload link (Lane B of docs/superpowers/specs/2026-11-01-rankhub-plan-ai-two-lanes-design.md).
// An AI app cannot push a PDF through a tool call, so field_plan_upload_link hands back a URL: POST a file to it (curl) or open it in a
// browser (one-file form). The token is an HMAC over {workspace, project, job, user, session_version, key id, expiry}. It authorises
// ONE job for 30 minutes and nothing else. It is not single use. The signing key is derived from the server secret with a purpose
// string, so a session cookie can never validate as an upload token and an upload token can never validate as a session.
// verifyUploadToken is CPU only (no database): the app calls it before a single body byte is read.
import crypto from 'node:crypto';
import { one } from '../db.js';
import { config } from '../config.js';
import { serverSecret } from '../auth.js';
import { PLAN_UPLOAD_RX } from '../security.js';
import * as team from './team.js';
import { oauthTokenById } from '../oauth/provider.js';
import { hasApp, APP_LABELS } from '../entitlements.js';
import { idleKeyClause } from '../api/keys.js'; // W10.4: an idle API key does not keep an upload link alive

export const UPLOAD_LINK_TTL_MS = 30 * 60 * 1000;
export const UPLOAD_LINK_PATH = '/api/v1/field/upload/';
export const UPLOAD_LINK_RATE = { limit: 12, seconds: 600 }; // POSTs per token per 10 minutes
const PURPOSE = 'rankhub:plan-upload-link:v1';
const TOKEN_RX = /^[A-Za-z0-9_-]{16,300}\.[A-Za-z0-9_-]{43}$/;
// The token in a request path, or null when the path is not an upload link (security.js decides what is public).
export const uploadLinkToken = (path) => PLAN_UPLOAD_RX.exec(String(path || '').split('?')[0])?.[1] ?? null;
export const isUploadLinkPath = (path) => uploadLinkToken(path) !== null;

const macKey = () => crypto.createHmac('sha256', serverSecret()).update(PURPOSE).digest();
const mac = (body) => crypto.createHmac('sha256', macKey()).update(body).digest('base64url');
const sameMac = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// { token, expires_at } for one job and one user. keyId = the API key that asked (a revoked key kills the link).
export function mintUploadToken({ workspaceId, projectId, jobId, userId, sessionVersion = 0, keyId = null }, now = Date.now()) {
  const exp = now + UPLOAD_LINK_TTL_MS;
  const body = Buffer.from(JSON.stringify({ p: 'plan-upload', w: Number(workspaceId), pr: Number(projectId), j: Number(jobId), u: Number(userId), sv: Number(sessionVersion) || 0, kid: keyId == null ? null : String(keyId), exp })).toString('base64url');
  return { token: `${body}.${mac(body)}`, expires_at: new Date(exp).toISOString(), expires_in_seconds: Math.round(UPLOAD_LINK_TTL_MS / 1000) };
}

// { ok: true, claims } | { ok: false, status: 401, error: 'invalid_token' } | { ok: false, status: 410, error: 'link_expired' }.
export function verifyUploadToken(token, now = Date.now()) {
  const bad = { ok: false, status: 401, error: 'invalid_token' };
  if (typeof token !== 'string' || !TOKEN_RX.test(token)) return bad;
  const [body, sig] = token.split('.');
  if (!sameMac(sig, mac(body))) return bad;
  let c;
  try { c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return bad; }
  if (!c || c.p !== 'plan-upload' || ![c.w, c.pr, c.j, c.u].every((n) => Number.isInteger(n) && n > 0) || !Number.isFinite(c.exp)) return bad;
  if (c.exp < now) return { ok: false, status: 410, error: 'link_expired' };
  return { ok: true, claims: c };
}

// The database side, run after the signature: the issuing user must still exist and be active, keep the same session version,
// still hold jobs.edit and documents.edit, still see the job, and the issuing API key (if any) must not be revoked.
// -> { ok: true, scope, job, user } | { ok: false, status, error, message }
export async function resolveUploadClaims(c) {
  const no = (status, error, message) => ({ ok: false, status, error, message });
  const user = await one('SELECT id, workspace_id, role, session_version, deactivated_at FROM users WHERE id=? AND workspace_id=?', [c.u, c.w]);
  if (!user || user.deactivated_at || Number(user.session_version || 0) !== Number(c.sv || 0)) return no(401, 'invalid_token', 'This upload link is no longer valid. Ask for a new one.');
  const dead = no(401, 'invalid_token', 'This upload link is no longer valid. Ask for a new one.');
  if (c.kid != null) {
    // The credential that asked must still be live. An API key is a number; an OAuth app token is o<number> (src/oauth/provider.js
    // shape()). Any other shape fails closed, so a link can never outlive a credential this code cannot check.
    if (/^\d+$/.test(c.kid)) {
      const idle = idleKeyClause();
      const key = await one(`SELECT id FROM api_keys WHERE id=? AND workspace_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())${idle.sql}`, [Number(c.kid), c.w, ...idle.args]);
      if (!key) return dead;
    } else if (/^o\d+$/.test(c.kid)) {
      const hit = await oauthTokenById(Number(c.kid.slice(1)), c.w);
      if (!hit || Number(hit.user.id) !== Number(c.u)) return dead;
    } else return dead;
  }
  const ws = await one('SELECT id, plan FROM workspaces WHERE id=?', [c.w]);
  if (!ws || !(await hasApp({ workspace: ws }, 'field'))) return no(403, 'app_not_enabled', `${APP_LABELS.field} is not enabled for this workspace.`);
  const job = await one('SELECT id, project_id, job_code, archived_at FROM field_jobs WHERE id=? AND workspace_id=?', [c.j, c.w]);
  if (!job || Number(job.project_id) !== c.pr) return no(404, 'not_found', 'No such job.');
  const scope = { workspaceId: c.w, projectId: job.project_id, userId: user.id, role: user.role };
  if (!(await team.canSeeJob(scope, job.id))) return no(404, 'not_found', 'No such job.');
  if (!(await team.can(scope, 'jobs.edit')) || !(await team.can(scope, 'documents.edit'))) return no(403, 'forbidden', 'The person who made this link can no longer edit jobs and documents.');
  if (job.archived_at) return no(409, 'conflict', 'This job is archived.');
  return { ok: true, scope, job, user };
}

export const uploadUrlFor = (token) => `${config.appUrl}${UPLOAD_LINK_PATH}${token}`;
