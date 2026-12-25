// src/field/document-link.js - RX-w2-44: an expiring download link for one File Manager file.
// A staff member opens GET /field/documents/<id>/link (signed in, same rules as downloading the file) and gets /dl/<token>. The token is an
// HMAC over { purpose, workspace, project, job, document, expiry }: it opens THAT file in THAT workspace and project for 10 minutes, as an
// attachment, with no session cookie (to hand to a customer or open on a phone). It is not single use and carries no user: nothing else is
// reachable with it. The signing key is derived from the server secret with a purpose string, so a session cookie can never validate as a
// download link and a download link can never validate as a session or as the plan upload link.
// verifyDownloadToken is CPU only (no database). An expired, tampered, malformed or wrong-purpose token all return null, and the route
// answers all of them, and a file that does not exist, with the same 404 body (no way to tell which, so no way to enumerate).
import crypto from 'node:crypto';
import { serverSecret } from '../auth.js';

export const LINK_TTL_MS = 10 * 60 * 1000;
export const LINK_PATH = '/dl/';
// src/security.js isPublicPath carries the same shape: keep the two in step.
export const LINK_PATH_RX = /^\/dl\/([A-Za-z0-9_-]{16,300}\.[A-Za-z0-9_-]{43})$/;
const PURPOSE = 'rankhub:document-download-link:v1';
const TOKEN_RX = /^[A-Za-z0-9_-]{16,300}\.[A-Za-z0-9_-]{43}$/;

const macKey = () => crypto.createHmac('sha256', serverSecret()).update(PURPOSE).digest();
const mac = (body) => crypto.createHmac('sha256', macKey()).update(body).digest('base64url');
const sameMac = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// jobId: the document's job, or null for a project-level file (stored as 0 and compared as 0).
export function mintDownloadToken({ workspaceId, projectId, jobId = null, documentId }, now = Date.now()) {
  const exp = now + LINK_TTL_MS;
  const body = Buffer.from(JSON.stringify({ p: 'doc-dl', w: Number(workspaceId), pr: Number(projectId), j: jobId == null ? 0 : Number(jobId), d: Number(documentId), exp })).toString('base64url');
  return { token: `${body}.${mac(body)}`, path: `${LINK_PATH}${body}.${mac(body)}`, expires_at: new Date(exp).toISOString(), expires_in_seconds: Math.round(LINK_TTL_MS / 1000) };
}

// The claims { w, pr, j, d, exp } of a good, unexpired token, else null.
export function verifyDownloadToken(token, now = Date.now()) {
  if (typeof token !== 'string' || !TOKEN_RX.test(token)) return null;
  const [body, sig] = token.split('.');
  if (!sameMac(sig, mac(body))) return null;
  let c;
  try { c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!c || c.p !== 'doc-dl' || ![c.w, c.pr, c.d].every((n) => Number.isInteger(n) && n > 0) || !Number.isInteger(c.j) || c.j < 0 || !Number.isFinite(c.exp)) return null;
  if (c.exp < now) return null;
  return c;
}

export const tokenOfPath = (path) => LINK_PATH_RX.exec(String(path || '').split('?')[0])?.[1] ?? null;
