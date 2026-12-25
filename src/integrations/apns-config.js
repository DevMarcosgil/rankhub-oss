// src/integrations/apns-config.js — the APNs key for the iPhone app (migration 262, Ruling R3). One row, id=1. Team ID,
// Key ID, bundle ID in clear; the .p8 private key sealed with src/vault.js bound to 'apns_config:1'. Entered by the
// operator (owner of the internal workspace) on /account/devices; no environment variable. The Team ID alone also
// serves /.well-known/apple-app-site-association (universal links).
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { seal, unseal } from '../vault.js';

export const DEFAULT_BUNDLE = 'pro.centraltree.rankhub';
export const BINDING = 'apns_config:1';
const ID10 = /^[A-Z0-9]{10}$/;
const BUNDLE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+){2,}$/;
let cache;
export function resetApnsConfigCache() { cache = undefined; }
const err = (statusCode, message) => Object.assign(new Error(message), { statusCode, apns: true });

export function parseP8(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 4000) return null;
  try {
    const k = crypto.createPrivateKey({ key: s, format: 'pem' });
    if (k.asymmetricKeyType !== 'ec' || k.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    return k.export({ type: 'pkcs8', format: 'pem' }).toString();
  } catch { return null; }
}
export function canManageApns(auth) { return auth?.kind === 'session' && auth.user?.role === 'owner' && auth.workspace?.plan === 'internal'; }

export async function saveApnsConfig(auth, input = {}) {
  if (!canManageApns(auth)) throw err(403, 'Only the owner of the internal workspace manages the app push key.');
  const team = String(input.team_id || '').trim().toUpperCase();
  const keyId = String(input.key_id || '').trim().toUpperCase();
  const bundle = String(input.bundle_id || '').trim() || DEFAULT_BUNDLE;
  if (!ID10.test(team)) throw err(400, 'Team ID is 10 letters and digits (Apple Developer > Membership).');
  if (keyId && !ID10.test(keyId)) throw err(400, 'Key ID is 10 letters and digits (Certificates, IDs & Profiles > Keys).');
  if (!BUNDLE.test(bundle) || bundle.length > 155) throw err(400, 'Bundle ID looks like pro.centraltree.rankhub.');
  let sealed = null;
  if (String(input.p8 || '').trim()) {
    const pem = parseP8(input.p8);
    if (!pem) throw err(400, 'That is not an APNs .p8 key (a P-256 private key in PEM).');
    sealed = JSON.stringify(seal({ pem }, BINDING));
  }
  await q(`INSERT INTO apns_config (id, team_id, key_id, bundle_id, key_sealed, updated_by) VALUES (1, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE team_id = VALUES(team_id), key_id = VALUES(key_id), bundle_id = VALUES(bundle_id), key_sealed = COALESCE(VALUES(key_sealed), key_sealed), updated_by = VALUES(updated_by)`,
  [team, keyId, bundle, sealed, Number(auth.user.id)]);
  resetApnsConfigCache();
  return { saved: true };
}

async function row() {
  if (cache === undefined) cache = (await one('SELECT team_id, key_id, bundle_id, key_sealed, updated_at FROM apns_config WHERE id = 1').catch(() => null)) || null;
  return cache;
}
export async function getTeamInfo() { const r = await row(); return r?.team_id ? { teamId: r.team_id, bundleId: r.bundle_id } : null; }
export async function apnsStatus() { const r = await row(); return r ? { teamId: r.team_id, keyId: r.key_id, bundleId: r.bundle_id, hasKey: !!r.key_sealed, updatedAt: r.updated_at } : null; }
export async function getApnsConfig() {
  const r = await row();
  if (!r?.key_sealed || !r.key_id) return null;
  const { pem } = unseal(r.key_sealed, BINDING);
  return { teamId: r.team_id, keyId: r.key_id, bundleId: r.bundle_id, privateKeyPem: pem };
}
export function aasaBody({ teamId, bundleId }) {
  return { applinks: { details: [{ appIDs: [`${teamId}.${bundleId}`], components: [{ '/': '/field/*' }, { '/': '/crm/notifications/*' }] }] } };
}
