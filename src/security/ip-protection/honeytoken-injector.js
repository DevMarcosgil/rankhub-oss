/**
 * honeytoken-injector.js
 * Provides forensic attribution for scraped API responses and copy-pasted
 * proprietary text templates without exposing PII.
 */

import crypto from 'node:crypto';

const ZW_ZERO = '\u200B';
const ZW_ONE = '\u200C';
const ZW_MARK = '\u200D';

export function createHoneytokenSignature(identity, secret) {
  if (!secret || typeof secret !== 'string' || secret.length < 16) {
    throw new Error('Honeytoken secret must be at least 16 characters');
  }
  const ws = String(identity?.workspaceId ?? '0');
  const proj = String(identity?.projectId ?? '0');
  const uid = String(identity?.userId ?? '0');
  const res = String(identity?.resource || 'default').slice(0, 64);
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`ht-v1|ws:${ws}|p:${proj}|u:${uid}|r:${res}`)
    .digest('hex')
    .slice(0, 16);
  return `rh-ht-1-${digest}`;
}

export function injectApiMetaWatermark(payload, identity, secret) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }
  const ref = createHoneytokenSignature(identity, secret);
  const existingMeta = payload._meta && typeof payload._meta === 'object' ? payload._meta : {};
  return {
    ...payload,
    _meta: { ...existingMeta, buildRef: ref },
  };
}

export function injectZeroWidthFingerprint(text, token) {
  if (typeof text !== 'string' || typeof token !== 'string' || !token) {
    return text;
  }
  const bytes = Buffer.from(token.slice(0, 32), 'utf8');
  let bits = '';
  for (const byte of bytes) {
    for (let b = 7; b >= 0; b -= 1) {
      bits += ((byte >> b) & 1) ? ZW_ONE : ZW_ZERO;
    }
  }
  return `${text}${ZW_MARK}${bits}${ZW_MARK}`;
}

export function decodeZeroWidthFingerprint(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf(ZW_MARK);
  if (start === -1) return null;
  const end = text.indexOf(ZW_MARK, start + 1);
  if (end === -1 || end <= start + 1) return null;

  const encoded = text.slice(start + 1, end);
  if (encoded.length % 8 !== 0) return null;

  const bytes = [];
  for (let i = 0; i < encoded.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j += 1) {
      const ch = encoded[i + j];
      if (ch === ZW_ONE) val = (val << 1) | 1;
      else if (ch === ZW_ZERO) val = (val << 1);
      else return null;
    }
    bytes.push(val);
  }
  return Buffer.from(bytes).toString('utf8');
}
