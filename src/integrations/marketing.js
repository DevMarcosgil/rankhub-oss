// Marketing destinations for the workflow actions Add to Google Analytics, Add to Google AdWords, Add to / Remove from a
// Custom Audience (Facebook) and Facebook Conversion API (GHL-585 to 589). Each builder below is pure (body in, body out)
// and each sender takes an injectable http, so tests run the whole path against a fake and nothing real is called.
//
// Credentials come from the environment only and are read here, never stored per workspace:
//   GA4_MEASUREMENT_ID, GA4_API_SECRET                                Google Analytics 4 Measurement Protocol
//   META_PIXEL_ID, META_CAPI_TOKEN                                     Meta Conversions API
//   META_AD_ACCOUNT_ID's custom audiences use META_CAPI_TOKEN too      (ads_management permission on the token)
//   GOOGLE_ADS_DEVELOPER_TOKEN, GOOGLE_ADS_CUSTOMER_ID, GOOGLE_ADS_CONVERSION_ACTION, GOOGLE_ADS_ACCESS_TOKEN
// None of these exist yet, so every action reports itself blocked until they do (and until the CRM_*_ENABLED flag is on).
import crypto from 'node:crypto';

const env = () => process.env;
export const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
export const hashEmail = (e) => { const s = String(e ?? '').trim().toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? sha256(s) : ''; };
export const hashPhone = (p) => { const d = String(p ?? '').replace(/\D/g, ''); const full = d.length === 10 ? `1${d}` : d; return full.length >= 8 && full.length <= 15 ? sha256(full) : ''; };

export function creds(provider) {
  const e = env();
  if (provider === 'ga4') return e.GA4_MEASUREMENT_ID && e.GA4_API_SECRET ? { measurementId: e.GA4_MEASUREMENT_ID, apiSecret: e.GA4_API_SECRET } : null;
  if (provider === 'meta_capi') return e.META_PIXEL_ID && e.META_CAPI_TOKEN ? { pixelId: e.META_PIXEL_ID, token: e.META_CAPI_TOKEN } : null;
  if (provider === 'meta_audience') return e.META_CAPI_TOKEN ? { token: e.META_CAPI_TOKEN } : null;
  if (provider === 'google_ads') return e.GOOGLE_ADS_DEVELOPER_TOKEN && e.GOOGLE_ADS_CUSTOMER_ID && e.GOOGLE_ADS_CONVERSION_ACTION && e.GOOGLE_ADS_ACCESS_TOKEN
    ? { developerToken: e.GOOGLE_ADS_DEVELOPER_TOKEN, customerId: String(e.GOOGLE_ADS_CUSTOMER_ID).replace(/\D/g, ''), conversionAction: e.GOOGLE_ADS_CONVERSION_ACTION, accessToken: e.GOOGLE_ADS_ACCESS_TOKEN } : null;
  return null;
}
export const NEEDS = {
  ga4: 'GA4_MEASUREMENT_ID and GA4_API_SECRET',
  meta_capi: 'META_PIXEL_ID and META_CAPI_TOKEN',
  meta_audience: 'META_CAPI_TOKEN (with ads_management)',
  google_ads: 'GOOGLE_ADS_DEVELOPER_TOKEN, GOOGLE_ADS_CUSTOMER_ID, GOOGLE_ADS_CONVERSION_ACTION and GOOGLE_ADS_ACCESS_TOKEN',
};

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const eventName = (v, fallback = 'workflow_event') => { const s = String(v || fallback).trim(); return /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(s) ? s : fallback; };

// ---------- GA4 Measurement Protocol ----------
export function ga4Body({ contactId, eventName: name, params = {} }) {
  return { client_id: `rankhub.${contactId}`, user_id: String(contactId), events: [{ name: eventName(name), params: Object.fromEntries(Object.entries(params).slice(0, 25).map(([k, v]) => [String(k).slice(0, 40), typeof v === 'number' ? v : String(v).slice(0, 100)])) }] };
}
export async function sendGa4(body, { http = fetch, c = creds('ga4') } = {}) {
  if (!c) throw new Error(`Google Analytics is not connected (${NEEDS.ga4})`);
  const url = `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(c.measurementId)}&api_secret=${encodeURIComponent(c.apiSecret)}`;
  const res = await http(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Google Analytics answered ${res.status}`);
  return { sent: true };
}

// ---------- Meta Conversions API ----------
export function capiBody({ eventName: name, contact, eventId, customData = {}, nowSec = Math.floor(Date.now() / 1000) }) {
  const user = {};
  const em = hashEmail(contact?.email); if (em) user.em = [em];
  const ph = hashPhone(contact?.phone); if (ph) user.ph = [ph];
  if (contact?.id != null) user.external_id = [sha256(`contact:${contact.id}`)];
  if (!user.em && !user.ph) throw new Error('This contact has no email or phone to match, so there is nothing to send');
  return { data: [{ event_name: eventName(name, 'Lead'), event_time: nowSec, action_source: 'system_generated', event_id: String(eventId || '').slice(0, 64) || undefined, user_data: user, custom_data: Object.fromEntries(Object.entries(customData).slice(0, 20).map(([k, v]) => [String(k).slice(0, 40), typeof v === 'number' ? v : String(v).slice(0, 100)])) }] };
}
export async function sendMetaCapi(body, { http = fetch, c = creds('meta_capi') } = {}) {
  if (!c) throw new Error(`Meta Conversions API is not connected (${NEEDS.meta_capi})`);
  const res = await http(`https://graph.facebook.com/v21.0/${encodeURIComponent(c.pixelId)}/events`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}` }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(`Meta answered ${res.status}: ${String(j.error?.message || 'error').slice(0, 160)}`);
  return { sent: true, received: j.events_received ?? null };
}

// ---------- Meta custom audiences ----------
export function audienceBody(contact) {
  const em = hashEmail(contact?.email); const ph = hashPhone(contact?.phone);
  if (!em && !ph) throw new Error('This contact has no email or phone to match, so it cannot join an audience');
  return { payload: { schema: ['EMAIL_SHA256', 'PHONE_SHA256'], data: [[em, ph]] } };
}
export async function changeMetaAudience(audienceId, op, body, { http = fetch, c = creds('meta_audience') } = {}) {
  if (!c) throw new Error(`Meta is not connected for audiences (${NEEDS.meta_audience})`);
  if (!ID.test(String(audienceId || ''))) throw new Error('The audience id is not valid');
  const res = await http(`https://graph.facebook.com/v21.0/${encodeURIComponent(audienceId)}/users`, { method: op === 'remove' ? 'DELETE' : 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}` }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(`Meta answered ${res.status}: ${String(j.error?.message || 'error').slice(0, 160)}`);
  return { sent: true, received: j.num_received ?? null };
}

// ---------- Google Ads click conversions ----------
export function adsBody({ gclid, valueCents, currency = 'USD', at = new Date(), conversionAction }) {
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(String(gclid || ''))) throw new Error('This contact has no Google click id (gclid), so there is no click to credit');
  const iso = new Date(at).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '+00:00');
  const conv = { gclid, conversionAction, conversionDateTime: iso };
  if (valueCents != null && Number.isFinite(Number(valueCents))) { conv.conversionValue = Number(valueCents) / 100; conv.currencyCode = /^[A-Z]{3}$/.test(currency) ? currency : 'USD'; }
  return { conversions: [conv], partialFailure: true };
}
export async function sendGoogleAds(body, { http = fetch, c = creds('google_ads') } = {}) {
  if (!c) throw new Error(`Google Ads is not connected (${NEEDS.google_ads})`);
  const withAction = { ...body, conversions: body.conversions.map((x) => ({ ...x, conversionAction: x.conversionAction || `customers/${c.customerId}/conversionActions/${c.conversionAction}` })) };
  const res = await http(`https://googleads.googleapis.com/v17/customers/${c.customerId}:uploadClickConversions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.accessToken}`, 'developer-token': c.developerToken }, body: JSON.stringify(withAction) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(`Google Ads answered ${res.status}: ${String(j.error?.message || 'error').slice(0, 160)}`);
  if (j.partialFailureError) throw new Error(`Google Ads rejected the conversion: ${String(j.partialFailureError.message || '').slice(0, 160)}`);
  return { sent: true };
}
