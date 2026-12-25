// src/integrations/fcm-config.js — the Firebase service account for the Android app (migration 920), the counterpart
// of src/integrations/apns-config.js. One row, id=1. Project ID and client email in clear; the service-account
// private key sealed with src/vault.js bound to 'fcm_config:1'. The operator pastes the Firebase service-account
// JSON once (Firebase console > Project settings > Service accounts); no environment variable.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { seal, unseal } from '../vault.js';
import { canManageApns } from './apns-config.js';

export const BINDING = 'fcm_config:1';
const PROJECT = /^[a-z][a-z0-9-]{2,29}$/;
const EMAIL = /^[^@\s]{1,80}@[^@\s]{1,120}\.[^@\s]{2,}$/;
let cache;
export function resetFcmConfigCache() { cache = undefined; }
const err = (statusCode, message) => Object.assign(new Error(message), { statusCode, fcm: true });

export function parseServiceAccount(text) {
  let j; try { j = JSON.parse(String(text || '')); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const projectId = String(j.project_id || '').trim();
  const clientEmail = String(j.client_email || '').trim();
  if (!PROJECT.test(projectId) || !EMAIL.test(clientEmail) || clientEmail.length > 190) return null;
  try {
    const k = crypto.createPrivateKey({ key: String(j.private_key || ''), format: 'pem' });
    if (k.asymmetricKeyType !== 'rsa') return null;
    return { projectId, clientEmail, privateKeyPem: k.export({ type: 'pkcs8', format: 'pem' }).toString() };
  } catch { return null; }
}
// Same operator gate as the APNs key: only the owner of the internal workspace manages the app push credentials.
export const canManageFcm = canManageApns;

export async function saveFcmConfig(auth, input = {}) {
  if (!canManageFcm(auth)) throw err(403, 'Only the owner of the internal workspace manages the app push key.');
  const sa = parseServiceAccount(input.service_account);
  if (!sa) throw err(400, 'That is not a Firebase service-account JSON (project_id, client_email and an RSA private_key).');
  await q(`INSERT INTO fcm_config (id, project_id, client_email, key_sealed, updated_by) VALUES (1, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE project_id = VALUES(project_id), client_email = VALUES(client_email), key_sealed = VALUES(key_sealed), updated_by = VALUES(updated_by)`,
  [sa.projectId, sa.clientEmail, JSON.stringify(seal({ pem: sa.privateKeyPem }, BINDING)), Number(auth.user.id)]);
  resetFcmConfigCache();
  return { saved: true };
}

async function row() {
  if (cache === undefined) cache = (await one('SELECT project_id, client_email, key_sealed, updated_at FROM fcm_config WHERE id = 1').catch(() => null)) || null;
  return cache;
}
export async function fcmStatus() { const r = await row(); return r ? { projectId: r.project_id, clientEmail: r.client_email, hasKey: !!r.key_sealed, updatedAt: r.updated_at } : null; }
export async function getFcmConfig() {
  const r = await row();
  if (!r?.key_sealed) return null;
  const { pem } = unseal(r.key_sealed, BINDING);
  return { projectId: r.project_id, clientEmail: r.client_email, privateKeyPem: pem };
}
