// GHL-775 (GHL parity W9.3, Batch T): regulatory and address bundles. Buying a number in a regulated country needs
// a verified address and a regulatory bundle at the carrier (Twilio Regulatory Compliance). This module keeps
// those records per project — addresses, and bundles that point at one — with their carrier status and SID typed
// in from the carrier's page, the same record-keeping pattern as crm_phone_registrations. Creating a bundle at
// Twilio stays a carrier-side step; nothing here calls the carrier. Behind CRM_PHONE_BUNDLES.
import { q, one } from '../../db.js';
import { fail } from '../store.js';
import { config } from '../../config.js';

export const bundlesOn = () => config.crm?.phoneBundles === true;
const need = () => { if (!bundlesOn()) fail(404, 'Not available on this server.', 'not_found'); };
export const BUNDLE_STATUSES = ['draft', 'pending_review', 'approved', 'rejected'];
export const END_USER_TYPES = ['business', 'individual'];
const txt = (v, max) => String(v ?? '').trim().slice(0, max);
const country = (v) => { const c = txt(v, 2).toUpperCase(); if (!/^[A-Z]{2}$/.test(c)) fail(400, 'Country is a two-letter code.'); return c; };
const status = (v) => { const s = txt(v, 20) || 'draft'; if (!BUNDLE_STATUSES.includes(s)) fail(400, `Status is one of ${BUNDLE_STATUSES.join(', ')}`); return s; };

export async function saveAddress(scope, input = {}) {
  need();
  const name = txt(input.name, 120);
  if (!name) fail(400, 'Name the address.');
  const v = { name, street: txt(input.street, 200), city: txt(input.city, 120), region: txt(input.region, 120), postal: txt(input.postal, 20), country: country(input.country || ''), status: status(input.status), provider_sid: txt(input.provider_sid, 64) || null };
  const prior = input.id ? await one('SELECT id FROM crm_phone_addresses WHERE id=? AND workspace_id=? AND project_id=?', [Number(input.id), scope.workspaceId, scope.projectId]) : null;
  if (input.id && !prior) fail(404, 'Address not found');
  if (prior) { await q('UPDATE crm_phone_addresses SET name=?, street=?, city=?, region=?, postal=?, country=?, status=?, provider_sid=? WHERE id=? AND workspace_id=? AND project_id=?', [v.name, v.street, v.city, v.region, v.postal, v.country, v.status, v.provider_sid, prior.id, scope.workspaceId, scope.projectId]); return { id: Number(prior.id), ...v }; }
  const r = await q('INSERT INTO crm_phone_addresses (workspace_id, project_id, name, street, city, region, postal, country, status, provider_sid, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, v.name, v.street, v.city, v.region, v.postal, v.country, v.status, v.provider_sid, scope.userId ?? null]);
  return { id: r.insertId, ...v };
}

export async function listAddresses(scope) {
  need();
  return q('SELECT id, name, street, city, region, postal, country, status, provider_sid, created_at FROM crm_phone_addresses WHERE workspace_id=? AND project_id=? ORDER BY name LIMIT 100', [scope.workspaceId, scope.projectId]);
}

export async function saveBundle(scope, input = {}) {
  need();
  const name = txt(input.name, 120);
  if (!name) fail(400, 'Name the bundle.');
  const eut = txt(input.end_user_type, 20) || 'business';
  if (!END_USER_TYPES.includes(eut)) fail(400, `End user type is one of ${END_USER_TYPES.join(', ')}`);
  let addressId = null;
  if (input.address_id) {
    const a = await one('SELECT id FROM crm_phone_addresses WHERE id=? AND workspace_id=? AND project_id=?', [Number(input.address_id), scope.workspaceId, scope.projectId]);
    if (!a) fail(404, 'Address not found');
    addressId = Number(a.id);
  }
  const v = { name, country: country(input.country || ''), end_user_type: eut, address_id: addressId, status: status(input.status), provider_sid: txt(input.provider_sid, 64) || null, requirements_note: txt(input.requirements_note, 500) };
  const prior = input.id ? await one('SELECT id FROM crm_phone_bundles WHERE id=? AND workspace_id=? AND project_id=?', [Number(input.id), scope.workspaceId, scope.projectId]) : null;
  if (input.id && !prior) fail(404, 'Bundle not found');
  if (prior) { await q('UPDATE crm_phone_bundles SET name=?, country=?, end_user_type=?, address_id=?, status=?, provider_sid=?, requirements_note=? WHERE id=? AND workspace_id=? AND project_id=?', [v.name, v.country, v.end_user_type, v.address_id, v.status, v.provider_sid, v.requirements_note, prior.id, scope.workspaceId, scope.projectId]); return { id: Number(prior.id), ...v }; }
  const r = await q('INSERT INTO crm_phone_bundles (workspace_id, project_id, name, country, end_user_type, address_id, status, provider_sid, requirements_note, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, v.name, v.country, v.end_user_type, v.address_id, v.status, v.provider_sid, v.requirements_note, scope.userId ?? null]);
  return { id: r.insertId, ...v };
}

export async function listBundles(scope) {
  need();
  return q('SELECT b.id, b.name, b.country, b.end_user_type, b.address_id, a.name AS address_name, b.status, b.provider_sid, b.requirements_note, b.created_at FROM crm_phone_bundles b LEFT JOIN crm_phone_addresses a ON a.id=b.address_id AND a.workspace_id=b.workspace_id WHERE b.workspace_id=? AND b.project_id=? ORDER BY b.name LIMIT 100', [scope.workspaceId, scope.projectId]);
}

export async function removeBundle(scope, id) {
  need();
  const r = await q('DELETE FROM crm_phone_bundles WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Bundle not found');
  return { id: Number(id) };
}

export async function removeAddress(scope, id) {
  need();
  const used = await one('SELECT COUNT(*) AS n FROM crm_phone_bundles WHERE workspace_id=? AND project_id=? AND address_id=?', [scope.workspaceId, scope.projectId, Number(id)]);
  if (Number(used.n)) fail(409, 'A bundle still uses this address. Point it at another address first.');
  const r = await q('DELETE FROM crm_phone_addresses WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Address not found');
  return { id: Number(id) };
}
