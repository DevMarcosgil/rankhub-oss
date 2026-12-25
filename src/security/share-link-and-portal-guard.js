// src/security/share-link-and-portal-guard.js
// Defensive guard for public report share links (src/tools/reports.js), CRM template shares
// (src/crm/email-library-w22.js), and public client portals.
// Standardizes 256-bit CSPRNG URL-safe tokens, SHA-256 hash-at-rest verification, TTL/max-use
// enforcement, and Referrer/Cache/Indexing headers that prevent bearer-URL leakage.
// Node 22 ESM, zero external deps.

import crypto from 'node:crypto';

export const STANDARD_SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{43,64}$/;

export function mintShareToken({ bytes = 36 } = {}) {
  const rawBytes = Math.max(32, Math.min(64, Number(bytes) || 36));
  const token = crypto.randomBytes(rawBytes).toString('base64url');
  const hash = hashShareToken(token);
  const hint = computeShareTokenHint(token);
  return { token, hash, hint };
}

export function hashShareToken(token) {
  if (typeof token !== 'string' || token.length < 24) {
    throw new Error('Share token must be a string of at least 24 characters');
  }
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function computeShareTokenHint(token) {
  if (typeof token !== 'string' || token.length < 12) return '';
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

export function verifyShareTokenRecord({
  presentedToken,
  record,
  nowMs = Date.now(),
  maxUsesDefault = 100,
} = {}) {
  if (typeof presentedToken !== 'string' || !STANDARD_SHARE_TOKEN_RE.test(presentedToken)) {
    return { ok: false, status: 404, reason: 'Invalid share token format' };
  }
  if (!record || typeof record !== 'object') {
    return { ok: false, status: 404, reason: 'Share record not found' };
  }
  if (!record.workspace_id || Number(record.workspace_id) <= 0) {
    return { ok: false, status: 404, reason: 'Share record missing valid workspace scope' };
  }
  if (record.revoked_at) {
    return { ok: false, status: 410, reason: 'Share link has been revoked' };
  }
  if (record.expires_at) {
    const expMs = typeof record.expires_at === 'number' ? record.expires_at : Date.parse(record.expires_at);
    if (!Number.isFinite(expMs) || nowMs >= expMs) {
      return { ok: false, status: 410, reason: 'Share link has expired' };
    }
  }
  const maxUses = record.max_uses === null || record.max_uses === undefined ? maxUsesDefault : Number(record.max_uses);
  const uses = Number(record.uses || 0);
  if (Number.isFinite(maxUses) && maxUses > 0 && uses >= maxUses) {
    return { ok: false, status: 410, reason: 'Share link usage limit reached' };
  }
  const expectedHash = String(record.token_hash || record.share_token_hash || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
    return { ok: false, status: 404, reason: 'Stored share token hash is missing or malformed' };
  }
  const actualHash = hashShareToken(presentedToken);
  const match = crypto.timingSafeEqual(Buffer.from(actualHash, 'hex'), Buffer.from(expectedHash, 'hex'));
  if (!match) {
    return { ok: false, status: 404, reason: 'Share token mismatch' };
  }
  return { ok: true, workspaceId: Number(record.workspace_id) };
}

export function buildPublicShareSecurityHeaders({ allowFraming = false } = {}) {
  return {
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'private, no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    ...(allowFraming ? {} : { 'X-Frame-Options': 'DENY' }),
  };
}

export function stripShareSecretsFromApiRow(row) {
  if (!row || typeof row !== 'object') return row;
  const copy = { ...row };
  delete copy.share_token;
  delete copy.share_token_hash;
  delete copy.token;
  delete copy.token_hash;
  return copy;
}
