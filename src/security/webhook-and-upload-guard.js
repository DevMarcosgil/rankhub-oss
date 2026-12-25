/**
 * RankHub Pre-Launch Security Hardening — Webhook HMAC, File Upload Magic-Byte Guard,
 * and SQL Sort / ReDoS Protections.
 *
 * Pure Node ESM, zero external dependencies.
 */
import crypto from 'node:crypto';

export function verifyHmacSignature({
  rawBody,
  signatureHeader,
  secret,
  algorithm = 'sha256',
  prefix = 'sha256=',
  encoding = 'hex',
}) {
  if (!secret || typeof secret !== 'string' || secret.length < 8) return false;
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  if (rawBody === undefined || rawBody === null) return false;

  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  let provided = signatureHeader.trim();
  if (prefix) {
    if (!provided.toLowerCase().startsWith(prefix.toLowerCase())) return false;
    provided = provided.slice(prefix.length).trim();
  }
  if (!provided) return false;

  const expected = crypto.createHmac(algorithm, secret).update(bodyBuf).digest(encoding);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function verifyTimestampedWebhook({
  rawBody,
  timestampSec,
  signatureHeader,
  secret,
  toleranceSec = 300,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const ts = Number(timestampSec);
  if (!Number.isFinite(ts) || ts <= 0) return { ok: false, reason: 'invalid_timestamp' };
  if (Math.abs(nowSec - ts) > toleranceSec) return { ok: false, reason: 'timestamp_out_of_window' };

  const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
  const signedPayload = `${Math.trunc(ts)}.${rawText}`;
  const valid = verifyHmacSignature({
    rawBody: signedPayload,
    signatureHeader,
    secret,
    algorithm: 'sha256',
    prefix: 'v1=',
    encoding: 'hex',
  });
  return valid ? { ok: true } : { ok: false, reason: 'invalid_signature' };
}

export function detectMagicFileType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return 'unknown';

  if (buffer.length >= 8 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'image/png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.slice(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  const head6 = buffer.slice(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') {
    return 'image/gif';
  }
  if (buffer.length >= 12 &&
    buffer.slice(0, 4).toString('ascii') === 'RIFF' &&
    buffer.slice(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (buffer[0] === 0x50 && buffer[1] === 0x4b && (buffer[2] === 0x03 || buffer[2] === 0x05)) {
    return 'application/zip';
  }
  const textHead = buffer.slice(0, 512).toString('utf8').trimStart().toLowerCase();
  if (textHead.startsWith('<svg') || textHead.includes('<svg ') || textHead.startsWith('<!doctype html') ||
      textHead.startsWith('<html') || textHead.startsWith('<script') || textHead.startsWith('<?xml')) {
    return 'dangerous/active-markup';
  }
  return 'unknown';
}

const BLOCKED_EXTS = new Set([
  'svg', 'html', 'htm', 'xhtml', 'js', 'mjs', 'cjs', 'php', 'phtml', 'exe', 'bat', 'cmd', 'sh', 'ps1', 'dll', 'scr', 'jsp', 'asp', 'aspx',
]);

export function sanitizeUploadFilename(rawName) {
  const base = String(rawName || 'upload')
    .replace(/\x00/g, '')
    .replace(/\\/g, '/')
    .split('/')
    .pop() || 'upload';
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return cleaned || 'upload';
}

export function validateUploadFile({
  buffer,
  filename,
  maxBytes = 10 * 1024 * 1024,
  allowedTypes = ['image/png', 'image/jpeg', 'application/pdf'],
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, code: 'UPLOAD_EMPTY', message: 'Uploaded file is empty.' };
  }
  if (buffer.length > maxBytes) {
    return { ok: false, code: 'UPLOAD_TOO_LARGE', message: `File exceeds ${maxBytes} bytes.` };
  }

  const safeName = sanitizeUploadFilename(filename);
  const ext = safeName.includes('.') ? safeName.split('.').pop().toLowerCase() : '';
  if (BLOCKED_EXTS.has(ext)) {
    return { ok: false, code: 'UPLOAD_BLOCKED_EXTENSION', message: `File extension .${ext} is not allowed.` };
  }

  const detectedMime = detectMagicFileType(buffer);
  if (detectedMime === 'dangerous/active-markup') {
    return { ok: false, code: 'UPLOAD_ACTIVE_MARKUP', message: 'Active HTML/SVG/XML markup uploads are blocked.' };
  }
  if (!allowedTypes.includes(detectedMime)) {
    return { ok: false, code: 'UPLOAD_DISALLOWED_TYPE', message: `Detected file type ${detectedMime} is not permitted.` };
  }

  return { ok: true, safeName, detectedMime, bytes: buffer.length };
}

export function sanitizeSqlSort(rawKey, allowlist, defaultKey) {
  const key = String(rawKey || '').trim();
  if (Object.hasOwn(allowlist, key)) {
    return { key, sql: allowlist[key] };
  }
  return { key: defaultKey, sql: allowlist[defaultKey] };
}

export function assertSafeRegexPattern(rawPattern, maxLen = 120) {
  if (typeof rawPattern !== 'string') {
    const err = new Error('Regex pattern must be a string.');
    err.code = 'REGEX_INVALID';
    throw err;
  }
  const p = rawPattern.trim();
  if (!p || p.length > maxLen) {
    const err = new Error(`Regex pattern must be 1..${maxLen} characters.`);
    err.code = 'REGEX_LENGTH';
    throw err;
  }
  if (/\([^)]*[+*?][^)]*\)\s*[+*{]/.test(p)) {
    const err = new Error('Nested quantifier regex patterns are blocked to prevent CPU exhaustion.');
    err.code = 'REGEX_REDOS';
    throw err;
  }
  if (/\\[1-9]/.test(p)) {
    const err = new Error('Backreferences in search regex are not permitted.');
    err.code = 'REGEX_BACKREF';
    throw err;
  }
  const repMatch = /\{(\d+)(?:,(\d*))?\}/.exec(p);
  if (repMatch && (Number(repMatch[1]) > 50 || Number(repMatch[2] || 0) > 50)) {
    const err = new Error('Quantifier repetition bound exceeds safety limit (50).');
    err.code = 'REGEX_QUANTIFIER_LIMIT';
    throw err;
  }
  try {
    new RegExp(p);
  } catch {
    const err = new Error('Regex pattern syntax is invalid.');
    err.code = 'REGEX_SYNTAX';
    throw err;
  }
  return p;
}
