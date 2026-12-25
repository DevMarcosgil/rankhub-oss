/**
 * RankHub Pre-Launch Security Hardening — Tenant-Bound AES-256-GCM Envelope Encryption
 * with Zero-Downtime Key Rotation.
 */
import crypto from 'node:crypto';

function assertKey32(keyBuf, kid) {
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) {
    const err = new Error(`Vault key "${kid}" must be exactly 32 bytes (AES-256).`);
    err.code = 'VAULT_INVALID_KEY';
    throw err;
  }
}

export function buildTenantAad({ workspaceId, connector }) {
  const ws = Number(workspaceId);
  const conn = String(connector || '').trim().toLowerCase();
  if (!Number.isSafeInteger(ws) || ws <= 0 || !conn) {
    throw new Error('Tenant AAD requires valid workspaceId and connector name.');
  }
  return Buffer.from(`rankhub:ws:${ws}:conn:${conn}`, 'utf8');
}

export function encryptTenantSecret({ plaintext, kid, keyBuf, workspaceId, connector }) {
  assertKey32(keyBuf, kid);
  if (!kid || !/^[a-zA-Z0-9_-]{1,32}$/.test(kid)) {
    throw new Error('Key ID (kid) must be 1..32 alphanumeric/underscore/dash characters.');
  }
  const iv = crypto.randomBytes(12);
  const aad = buildTenantAad({ workspaceId, connector });
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${kid}:${iv.toString('base64url')}:${tag.toString('base64url')}:${enc.toString('base64url')}`;
}

export function decryptTenantSecret({ envelope, keyring, workspaceId, connector }) {
  if (typeof envelope !== 'string') {
    const err = new Error('Encrypted envelope must be a string.');
    err.code = 'VAULT_MALFORMED';
    throw err;
  }
  const parts = envelope.split(':');
  if (parts.length !== 5 || parts[0] !== 'v1') {
    const err = new Error('Unsupported vault envelope version or format.');
    err.code = 'VAULT_MALFORMED';
    throw err;
  }
  const [, kid, ivB64, tagB64, ctB64] = parts;
  const keyBuf = keyring instanceof Map ? keyring.get(kid) : keyring?.[kid];
  if (!keyBuf) {
    const err = new Error(`Unknown vault key ID: ${kid}`);
    err.code = 'VAULT_UNKNOWN_KID';
    throw err;
  }
  assertKey32(keyBuf, kid);

  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const ct = Buffer.from(ctB64, 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    const err = new Error('Invalid GCM IV or authentication tag length.');
    err.code = 'VAULT_MALFORMED';
    throw err;
  }

  const aad = buildTenantAad({ workspaceId, connector });
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);

  try {
    const dec = Buffer.concat([decipher.update(ct), decipher.final()]);
    return { plaintext: dec.toString('utf8'), kid };
  } catch {
    const err = new Error('Vault ciphertext authentication failed (tampered or wrong tenant context).');
    err.code = 'VAULT_AUTH_FAILED';
    throw err;
  }
}

export function rotateTenantSecret({ envelope, keyring, targetKid, workspaceId, connector }) {
  const { plaintext, kid } = decryptTenantSecret({ envelope, keyring, workspaceId, connector });
  if (kid === targetKid) {
    return { rotated: false, envelope, fromKid: kid, toKid: targetKid };
  }
  const targetKey = keyring instanceof Map ? keyring.get(targetKid) : keyring?.[targetKid];
  const nextEnvelope = encryptTenantSecret({
    plaintext,
    kid: targetKid,
    keyBuf: targetKey,
    workspaceId,
    connector,
  });
  return { rotated: true, envelope: nextEnvelope, fromKid: kid, toKid: targetKid };
}
