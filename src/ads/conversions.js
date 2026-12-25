// Conversion events back to the ad platforms (GHL parity wave 2, lane 13): Meta Conversions API and Google Ads offline
// conversions. An event is queued with its identifiers ALREADY HASHED (sha256 of the normalised email and phone, as both
// platforms require); the raw values are never stored in ad_conversions. Sending needs the platform credential and is a
// separate explicit step (flush). Without a credential events stay queued and nothing leaves the server.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { metaCreds, googleCreds, NEEDS } from './creds.js';
import { headers as googleHeaders } from './google.js';

export const PLATFORMS = ['meta', 'google'];
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const hashEmail = (e) => { const v = String(e || '').trim().toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? sha(v) : ''; };
/** Digits only, with the US country code added to a 10-digit number: the format both platforms hash. */
export const hashPhone = (p) => { let d = String(p || '').replace(/\D/g, ''); if (d.length === 10) d = `1${d}`; return d.length >= 11 && d.length <= 15 ? sha(d) : ''; };

/** Queue one event for a CRM contact. Idempotent per (project, platform, eventId). */
export async function queueConversion(scope, { platform, eventName, contactId, valueCents = null, currency = 'USD', clickId = '', eventId = '', eventTime = null }) {
  if (!PLATFORMS.includes(platform)) fail(400, 'Choose meta or google');
  const name = String(eventName || '').trim().slice(0, 80);
  if (!/^[A-Za-z][A-Za-z0-9_ ]{0,79}$/.test(name)) fail(400, 'Use a short event name such as Lead or Purchase');
  const c = await one('SELECT id, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [Number(contactId), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  const user = {};
  const em = hashEmail(c.email); const ph = hashPhone(c.phone);
  if (em) user.em = em;
  if (ph) user.ph = ph;
  const click = String(clickId || '').trim().slice(0, 255);
  if (platform === 'google' && !click) fail(400, 'Google offline conversions need the click id (gclid) of the ad click');
  if (!em && !ph && !click) fail(400, 'This contact has no email, phone or click id to match on');
  const id = String(eventId || '').trim().slice(0, 80) || crypto.randomBytes(12).toString('hex');
  const when = eventTime ? new Date(eventTime) : new Date();
  if (Number.isNaN(when.getTime())) fail(400, 'Use a valid event time');
  const cents = valueCents == null || valueCents === '' ? null : Math.round(Number(valueCents));
  if (cents != null && !(Number.isSafeInteger(cents) && cents >= 0)) fail(400, 'Value is cents, zero or more');
  const r = await q('INSERT IGNORE INTO ad_conversions (workspace_id, project_id, platform, event_name, event_id, event_time, contact_id, value_cents, currency, user_data, click_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, platform, name, id, when, c.id, cents, /^[A-Z]{3}$/.test(currency) ? currency : 'USD', JSON.stringify(user), click || null]);
  return { queued: r.affectedRows > 0, eventId: id };
}

export async function listConversions(scope, { status = '' } = {}) {
  const where = ['workspace_id=?', 'project_id=?']; const args = [scope.workspaceId, scope.projectId];
  if (['queued', 'sent', 'failed'].includes(status)) { where.push('status=?'); args.push(status); }
  return q(`SELECT id, platform, event_name, event_time, contact_id, value_cents, status, error, sent_at FROM ad_conversions WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 200`, args);
}

/** Pure. The Conversions API body for queued rows. */
export function metaEvents(rows) {
  return { data: rows.map((r) => {
    const u = JSON.parse(r.user_data || '{}');
    return { event_name: r.event_name, event_time: Math.floor(new Date(r.event_time).getTime() / 1000), event_id: r.event_id, action_source: 'system_generated', user_data: { ...(u.em ? { em: [u.em] } : {}), ...(u.ph ? { ph: [u.ph] } : {}) }, ...(r.value_cents != null ? { custom_data: { value: Number(r.value_cents) / 100, currency: r.currency } } : {}) };
  }) };
}

const gTime = (d) => `${new Date(d).toISOString().slice(0, 19).replace('T', ' ')}+00:00`;
/** Pure. The uploadClickConversions body; rows without a click id are left out (they cannot be matched). */
export function googleUpload(rows, { customerId, conversionAction }) {
  return { conversions: rows.filter((r) => r.click_id).map((r) => ({ gclid: r.click_id, conversionAction: `customers/${customerId}/conversionActions/${conversionAction}`, conversionDateTime: gTime(r.event_time), ...(r.value_cents != null ? { conversionValue: Number(r.value_cents) / 100, currencyCode: r.currency } : {}) })), partialFailure: true };
}

/** Sends queued events of one platform (max 200). Needs the platform credential; otherwise nothing is sent and the rows stay queued. */
export async function flush(scope, platform, { http = globalThis.fetch } = {}) {
  if (!PLATFORMS.includes(platform)) fail(400, 'Choose meta or google');
  const rows = await q('SELECT * FROM ad_conversions WHERE workspace_id=? AND project_id=? AND platform=? AND status="queued" ORDER BY id LIMIT 200', [scope.workspaceId, scope.projectId, platform]);
  if (!rows.length) return { sent: 0, failed: 0 };
  const ids = rows.map((r) => r.id);
  const mark = (status, error) => q(`UPDATE ad_conversions SET status=?, error=?, sent_at=${status === 'sent' ? 'NOW()' : 'NULL'} WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')}) AND status="queued"`, [status, error, scope.workspaceId, scope.projectId, ...ids]);
  if (platform === 'meta') {
    const c = metaCreds();
    if (!c || !c.pixelId) throw Object.assign(new Error('needs ADS_META_TOKEN, ADS_META_ACCOUNT and ADS_META_PIXEL (the dataset id)'), { code: 'needs_credentials', needs: NEEDS.meta });
    const res = await http(`https://graph.facebook.com/v21.0/${encodeURIComponent(c.pixelId)}/events`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}` }, body: JSON.stringify(metaEvents(rows)) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) { const msg = `Meta ${res.status}: ${String(json?.error?.message || '').replace(c.token, '[token]').slice(0, 300)}`; await mark('failed', msg); return { sent: 0, failed: rows.length, error: msg }; }
    await mark('sent', null);
    return { sent: rows.length, failed: 0 };
  }
  const c = googleCreds();
  if (!c || !c.conversionAction) throw Object.assign(new Error('needs ADS_GOOGLE_TOKEN, ADS_GOOGLE_DEVELOPER_TOKEN, ADS_GOOGLE_CUSTOMER_ID and ADS_GOOGLE_CONVERSION_ACTION'), { code: 'needs_credentials', needs: NEEDS.google });
  const body = googleUpload(rows, c);
  const res = await http(`https://googleads.googleapis.com/v21/customers/${c.customerId}:uploadClickConversions`, { method: 'POST', headers: googleHeaders(c), body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const msg = `Google Ads ${res.status}: ${String(json?.error?.message || '').replace(c.token, '[token]').replace(c.developerToken, '[token]').slice(0, 300)}`; await mark('failed', msg); return { sent: 0, failed: rows.length, error: msg }; }
  await mark('sent', null);
  return { sent: body.conversions.length, failed: 0, partial: json.partialFailureError ? String(json.partialFailureError.message || '').slice(0, 200) : undefined };
}
