/**
 * RankHub Pre-Launch Security Hardening — Prototype Pollution Scrubber,
 * Mass-Assignment Allowlist Picker, Safe JSON Depth Parser, and Sandboxed Path Resolver.
 */
import path from 'node:path';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function stripDangerousKeys(value, { maxDepth = 16 } = {}, depth = 0) {
  if (depth > maxDepth) {
    const err = new Error(`JSON nesting exceeds maximum depth (${maxDepth}).`);
    err.code = 'JSON_MAX_DEPTH';
    throw err;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripDangerousKeys(item, { maxDepth }, depth + 1));
  }
  const out = Object.create(null);
  for (const [k, v] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    out[k] = stripDangerousKeys(v, { maxDepth }, depth + 1);
  }
  return out;
}

export function pickAllowedFields(body, allowedKeys = []) {
  const out = Object.create(null);
  if (!body || typeof body !== 'object') return out;
  for (const key of allowedKeys) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (Object.hasOwn(body, key)) {
      out[key] = body[key];
    }
  }
  return out;
}

export function safeJsonParse(rawText, { maxBytes = 256 * 1024, maxDepth = 16 } = {}) {
  if (typeof rawText !== 'string') {
    const err = new Error('JSON input must be a string.');
    err.code = 'JSON_INVALID';
    throw err;
  }
  if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
    const err = new Error(`JSON payload exceeds maximum size (${maxBytes} bytes).`);
    err.code = 'JSON_TOO_LARGE';
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const err = new Error('Malformed JSON payload.');
    err.code = 'JSON_SYNTAX';
    throw err;
  }
  return stripDangerousKeys(parsed, { maxDepth });
}

export function resolveSandboxedPath(baseDir, untrustedRelPath) {
  if (typeof baseDir !== 'string' || !baseDir.trim()) {
    const err = new Error('Base directory is required.');
    err.code = 'PATH_INVALID_BASE';
    throw err;
  }
  if (typeof untrustedRelPath !== 'string' || !untrustedRelPath.trim() || untrustedRelPath.includes('\x00')) {
    const err = new Error('Invalid or null-byte file path.');
    err.code = 'PATH_TRAVERSAL';
    throw err;
  }
  const normalizedBase = path.resolve(baseDir);
  const candidate = path.resolve(normalizedBase, untrustedRelPath.replace(/\\/g, '/'));
  const baseWithSep = normalizedBase.endsWith(path.sep) ? normalizedBase : `${normalizedBase}${path.sep}`;

  if (candidate !== normalizedBase && !candidate.startsWith(baseWithSep)) {
    const err = new Error('Path traversal outside sandbox base directory blocked.');
    err.code = 'PATH_TRAVERSAL';
    throw err;
  }
  return candidate;
}
