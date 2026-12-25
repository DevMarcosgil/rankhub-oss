import crypto from 'node:crypto';
import { config } from './config.js';

function key() {
  const encoded = process.env.CONNECTOR_ENCRYPTION_KEY || '';
  if (encoded) {
    const raw = Buffer.from(encoded, 'base64');
    if (raw.length !== 32 || raw.toString('base64') !== encoded) throw new Error('CONNECTOR_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
    return raw;
  }
  if (config.isProd()) throw new Error('CONNECTOR_ENCRYPTION_KEY is required');
  return crypto.createHash('sha256').update(config.sessionSecret || 'rankhub-local-development-only').digest();
}

export function seal(value, binding) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(binding));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

export function unseal(envelope, binding, { allowLegacy = false } = {}) {
  const value = typeof envelope === 'string' ? JSON.parse(envelope) : envelope;
  if (value?.v !== 1 || !value.ciphertext) {
    if (allowLegacy && !config.isProd()) return value || {};
    throw new Error('Connection requires encryption migration before use');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(value.iv, 'base64'));
  decipher.setAAD(Buffer.from(binding));
  decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(value.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
}
