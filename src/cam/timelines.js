/**
 * CompanyCam Pro — Shareable Live Timelines & Guest Upload Magic Links
 */

import crypto from 'node:crypto';

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function generateShareToken(prefix = 'ccam') {
  const raw = `${prefix}_${crypto.randomBytes(24).toString('base64url')}`;
  return {
    raw_token: raw,
    token_hash: sha256Hex(raw),
    token_hint: raw.slice(-6),
  };
}

export function timingSafeHashMatch(candidateRaw, storedHash) {
  if (!candidateRaw || !storedHash) return false;
  const a = Buffer.from(sha256Hex(candidateRaw), 'utf8');
  const b = Buffer.from(String(storedHash), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function buildTimelineRecord(input = {}) {
  const { raw_token, token_hash, token_hint } = generateShareToken('tl');
  const scope = ['view_only', 'comment', 'collaborator'].includes(input.access_scope)
    ? input.access_scope
    : 'view_only';
  const pin = input.pin ? String(input.pin).trim() : null;
  const expiresAt = input.expires_in_days
    ? new Date(Date.now() + Math.max(1, Math.min(365, Number(input.expires_in_days))) * 86400000).toISOString()
    : input.expires_at || null;

  return {
    raw_token,
    record: {
      job_id: Number(input.job_id),
      title: String(input.title || 'Live Project Timeline').trim().slice(0, 180),
      share_token_hash: token_hash,
      share_token_hint: token_hint,
      access_scope: scope,
      pin_hash: pin ? sha256Hex(pin) : null,
      tag_filter: Array.isArray(input.tag_filter) ? input.tag_filter.map(String) : [],
      show_annotations: input.show_annotations !== false,
      show_comments: Boolean(input.show_comments),
      show_timestamps: input.show_timestamps !== false,
      view_count: 0,
      status: 'active',
      expires_at: expiresAt,
    },
  };
}

export function verifyTimelineAccess(record, rawToken, pinAttempt = null, nowMs = Date.now()) {
  if (!record || record.status !== 'active') return { allowed: false, reason: 'inactive_or_missing' };
  if (!timingSafeHashMatch(rawToken, record.share_token_hash)) return { allowed: false, reason: 'invalid_token' };
  if (record.expires_at && Date.parse(record.expires_at) < nowMs) return { allowed: false, reason: 'expired' };
  if (record.pin_hash) {
    if (!pinAttempt || !timingSafeHashMatch(String(pinAttempt).trim(), record.pin_hash)) {
      return { allowed: false, reason: 'pin_required' };
    }
  }
  return { allowed: true, scope: record.access_scope };
}

export function buildGuestUploadLink(input = {}) {
  const { raw_token, token_hash, token_hint } = generateShareToken('gu');
  const expiresAt = input.expires_in_days
    ? new Date(Date.now() + Math.max(1, Math.min(90, Number(input.expires_in_days))) * 86400000).toISOString()
    : input.expires_at || null;

  return {
    raw_token,
    record: {
      job_id: Number(input.job_id),
      label: String(input.label || 'Guest Photo Upload Link').trim().slice(0, 160),
      token_hash,
      token_hint,
      require_moderation: input.require_moderation !== false,
      max_uploads: Math.max(1, Math.min(500, Number(input.max_uploads ?? 50))),
      upload_count: 0,
      status: 'active',
      expires_at: expiresAt,
    },
  };
}

export function verifyGuestUploadAccess(record, rawToken, nowMs = Date.now()) {
  if (!record || record.status !== 'active') return { allowed: false, reason: 'inactive_or_missing' };
  if (!timingSafeHashMatch(rawToken, record.token_hash)) return { allowed: false, reason: 'invalid_token' };
  if (record.expires_at && Date.parse(record.expires_at) < nowMs) return { allowed: false, reason: 'expired' };
  if (Number(record.upload_count || 0) >= Number(record.max_uploads || 50)) {
    return { allowed: false, reason: 'upload_limit_reached' };
  }
  return { allowed: true, require_moderation: Boolean(record.require_moderation) };
}
