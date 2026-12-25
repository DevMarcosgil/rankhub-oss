// GHL-761 (GHL parity W9.3, Batch T): A2P brand registration profile. Filing the brand with Twilio exists
// (src/crm/phone/w25.js fileBrand, behind CRM_A2P_FILING) but it submits two Trust Hub bundle SIDs — the business
// facts The Campaign Registry asks for had nowhere to live. This module stores that profile per project (the tax
// id sealed, only its last two digits ever shown) and answers the readiness question: which required facts are
// still missing before the brand can be registered. Behind CRM_A2P_BRAND_PROFILE.
import { q, one } from '../../db.js';
import { fail } from '../store.js';
import { config } from '../../config.js';
import { seal } from '../../vault.js';

export const brandProfileOn = () => config.crm?.a2pBrandProfile === true;
const need = () => { if (!brandProfileOn()) fail(404, 'Not available on this server.', 'not_found'); };

export const ENTITY_TYPES = ['sole_proprietor', 'llc', 'corporation', 'partnership', 'non_profit', 'government', 'cooperative'];
export const REQUIRED = [
  ['legal_name', 'Legal business name'], ['entity_type', 'Business type'], ['tax_id', 'Tax id (EIN)'], ['vertical', 'Industry'],
  ['website', 'Website'], ['street', 'Street address'], ['city', 'City'], ['region', 'State / region'], ['postal', 'Postal code'],
  ['contact_name', 'Contact name'], ['contact_email', 'Contact email'], ['contact_phone', 'Contact phone'],
];
const TEXT_FIELDS = ['legal_name', 'vertical', 'website', 'street', 'city', 'region', 'postal', 'contact_name', 'contact_email', 'contact_phone'];
const txt = (v, max) => String(v ?? '').trim().slice(0, max);

/** Pure: what a stored profile still needs before the brand can be registered. */
export function brandReadiness(profile) {
  if (!profile) return { ready: false, missing: REQUIRED.map(([, label]) => label) };
  const missing = [];
  for (const [key, label] of REQUIRED) {
    if (key === 'tax_id') { if (!profile.tax_id_last2) missing.push(label); continue; }
    if (!String(profile[key] || '').trim()) missing.push(label);
  }
  if (profile.contact_email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(profile.contact_email)) missing.push('Contact email (a valid address)');
  if (profile.website && !/^https?:\/\/\S+$/i.test(profile.website)) missing.push('Website (a full web address)');
  return { ready: missing.length === 0, missing };
}

export async function saveBrandProfile(scope, input = {}) {
  need();
  const cur = await one('SELECT * FROM crm_a2p_brand_profiles WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const v = {};
  for (const f of TEXT_FIELDS) v[f] = input[f] !== undefined ? txt(input[f], f === 'website' ? 300 : 200) : (cur?.[f] || '');
  v.entity_type = input.entity_type !== undefined ? txt(input.entity_type, 40) : (cur?.entity_type || '');
  if (v.entity_type && !ENTITY_TYPES.includes(v.entity_type)) fail(400, `Business type is one of ${ENTITY_TYPES.join(', ')}`);
  v.country = (input.country !== undefined ? txt(input.country, 2).toUpperCase() : (cur?.country || 'US')) || 'US';
  if (!/^[A-Z]{2}$/.test(v.country)) fail(400, 'Country is a two-letter code.');
  let sealed = cur?.tax_id_sealed || null; let last2 = cur?.tax_id_last2 || '';
  if (input.tax_id !== undefined && String(input.tax_id).trim() !== '') {
    const tax = String(input.tax_id).replace(/[^\dA-Za-z]/g, '');
    if (tax.length < 4) fail(400, 'The tax id looks too short.');
    sealed = JSON.stringify(seal(tax, `a2p-brand:${scope.workspaceId}:${scope.projectId}`));
    last2 = tax.slice(-2);
  }
  const readiness = brandReadiness({ ...v, tax_id_last2: last2 });
  const status = readiness.ready ? 'ready' : 'draft';
  if (cur) {
    await q(`UPDATE crm_a2p_brand_profiles SET legal_name=?, entity_type=?, vertical=?, website=?, street=?, city=?, region=?, postal=?, country=?, contact_name=?, contact_email=?, contact_phone=?, tax_id_sealed=?, tax_id_last2=?, status=?, updated_by=? WHERE id=? AND workspace_id=? AND project_id=?`,
      [v.legal_name, v.entity_type, v.vertical, v.website, v.street, v.city, v.region, v.postal, v.country, v.contact_name, v.contact_email, v.contact_phone, sealed, last2, status, scope.userId ?? null, cur.id, scope.workspaceId, scope.projectId]);
    return { id: Number(cur.id), status, readiness };
  }
  const r = await q(`INSERT INTO crm_a2p_brand_profiles (workspace_id, project_id, legal_name, entity_type, vertical, website, street, city, region, postal, country, contact_name, contact_email, contact_phone, tax_id_sealed, tax_id_last2, status, updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [scope.workspaceId, scope.projectId, v.legal_name, v.entity_type, v.vertical, v.website, v.street, v.city, v.region, v.postal, v.country, v.contact_name, v.contact_email, v.contact_phone, sealed, last2, status, scope.userId ?? null]);
  return { id: r.insertId, status, readiness };
}

export async function readBrandProfile(scope) {
  need();
  const r = await one('SELECT id, legal_name, entity_type, vertical, website, street, city, region, postal, country, contact_name, contact_email, contact_phone, tax_id_last2, status, updated_at FROM crm_a2p_brand_profiles WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (!r) return { profile: null, readiness: brandReadiness(null) };
  return { profile: { ...r, tax_id_on_file: !!r.tax_id_last2 }, readiness: brandReadiness(r) };
}
