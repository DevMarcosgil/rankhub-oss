// Pure rules for W2.5 (GHL parity: default phone preferences D-A1-112, number intelligence D-A1-103/109, port-in D-A1-110, A2P filing GHL-131).
// No database, no network. Every function returns { value } or { error } (or a plain value), never throws for bad input.
import * as R from './rules.js';
import { phoneIssue } from '../phone-check.js';

const bool = (v) => (['1', 'true', 'on', 'yes', 1, true].includes(v) ? 1 : 0);
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

// ---------- default phone preferences for new numbers (D-A1-112) ----------
export const DEFAULT_ROUTES = ['voicemail', 'forward', 'ring_user'];
export const PREF_KEYS = ['route', 'forward_ring_seconds', 'whisper', 'record_calls', 'recording_notice', 'voicemail_enabled', 'voicemail_greeting', 'missed_call_textback', 'textback_body', 'capabilities'];
export const PREF_FALLBACK = { route: 'forward', forward_ring_seconds: 20, whisper: '', record_calls: 0, recording_notice: '', voicemail_enabled: 1, voicemail_greeting: '', missed_call_textback: 0, textback_body: '', capabilities: 'sms,mms,voice' };
export function cleanPhonePrefs(input = {}) {
  const v = {};
  if (input.route !== undefined && input.route !== '') { if (!DEFAULT_ROUTES.includes(input.route)) return { error: `Route is one of ${DEFAULT_ROUTES.join(', ')}` }; v.route = input.route; }
  if (input.forward_ring_seconds !== undefined && input.forward_ring_seconds !== '') {
    const s = Number(input.forward_ring_seconds);
    if (!Number.isInteger(s) || s < 5 || s > 60) return { error: 'Ring time is 5 to 60 seconds' };
    v.forward_ring_seconds = s;
  }
  for (const [k, max] of [['whisper', 200], ['recording_notice', 300], ['voicemail_greeting', 500], ['textback_body', 320]]) {
    if (input[k] !== undefined) { if (String(input[k]).length > max) return { error: `${k.replace(/_/g, ' ')} is too long` }; v[k] = text(input[k], max); }
  }
  for (const k of ['record_calls', 'voicemail_enabled', 'missed_call_textback']) if (input[k] !== undefined) v[k] = bool(input[k]);
  if (input.capabilities !== undefined && input.capabilities !== '') {
    const caps = [...new Set((Array.isArray(input.capabilities) ? input.capabilities : String(input.capabilities).split(',')).map((c) => String(c).trim()).filter(Boolean))];
    if (!caps.length || caps.some((c) => !['sms', 'mms', 'voice', 'whatsapp'].includes(c))) return { error: 'Capabilities are sms, mms, voice, whatsapp' };
    v.capabilities = caps.join(',');
  }
  return { value: v };
}
// What a new number starts with: the built-in values, then the workspace's saved defaults. (A forward route on a number with no
// forwarding number rings nothing and goes to voicemail, the same as today, so it is safe as a default.)
export function applyDefaults(saved = {}) {
  const out = { ...PREF_FALLBACK };
  for (const k of PREF_KEYS) if (saved[k] !== undefined && saved[k] !== null) out[k] = saved[k];
  return out;
}

// ---------- number intelligence (D-A1-103, D-A1-109) ----------
const TYPE_MAP = { mobile: 'mobile', landline: 'landline', fixedvoip: 'voip', nonfixedvoip: 'voip', voip: 'voip', tollfree: 'toll_free', personal: 'other', premium: 'other', sharedcost: 'other', uan: 'other', voicemail: 'other', pager: 'other' };
export const lineTypeOf = (word) => TYPE_MAP[String(word ?? '').toLowerCase().replace(/[\s_-]/g, '')] || 'unknown';
// The risk word comes from our own cut-offs on the number the carrier lookup returns (0 to 100, higher = riskier). Missing = unknown, never "none".
export function spamRiskOf(score) {
  if (score === null || score === undefined || score === '' || !Number.isFinite(Number(score))) return 'unknown';
  const n = Number(score);
  return n >= 75 ? 'high' : n >= 50 ? 'medium' : 'none';
}
// A Twilio Lookup v2 answer -> the shape we store. Anything the lookup did not return stays empty or unknown.
export function lookupFromTwilio(j = {}) {
  const lt = j.line_type_intelligence || {}; const cn = j.caller_name || {}; const sp = j.sms_pumping_risk || {};
  const score = sp.sms_pumping_risk_score ?? null;
  return {
    valid: j.valid === false ? 0 : 1,
    line_type: lineTypeOf(lt.type), carrier: text(lt.carrier_name, 80),
    caller_name: text(cn.caller_name, 80), caller_type: text(cn.caller_type, 20).toLowerCase(),
    risk_score: score === null ? null : Math.max(0, Math.min(100, Math.round(Number(score)))), spam_risk: spamRiskOf(score),
  };
}
// First text to a contact: shape first (free), then the lookup when one was made.
export function textDecision({ phone, lookup = null, blockLandline = false }) {
  const issue = phoneIssue(phone);
  if (issue) return { ok: false, reason: `This phone number cannot be texted (${ISSUES[issue] || issue})` };
  if (lookup) {
    if (!Number(lookup.valid)) return { ok: false, reason: 'The carrier says this is not a working phone number' };
    if (blockLandline && lookup.line_type === 'landline') return { ok: false, reason: 'This number is a landline; a text cannot reach it' };
  }
  return { ok: true, reason: '' };
}
const ISSUES = { empty: 'empty', too_short: 'too short', too_long: 'too long', invalid_area_code: 'invalid area code', invalid_exchange: 'invalid exchange', repeated_digits: 'repeated digits', reserved_fictional: 'reserved test number' };
// First email to a contact: only an address that cannot receive mail stops the send. Risky and unknown go through.
export const emailDecision = (r) => (r?.result === 'invalid' ? { ok: false, reason: `This email address cannot be used: ${r.reason || 'invalid'}` } : { ok: true, reason: '' });

// ---------- port-in (D-A1-110) ----------
export const PORT_STATES = ['draft', 'submitted', 'in_review', 'scheduled', 'completed', 'rejected', 'cancelled'];
export const PORT_OPEN = new Set(['draft', 'submitted', 'in_review', 'scheduled']);
export function cleanPort(input = {}, { requireLoa = false } = {}) {
  const e164 = R.toE164(input.e164 || input.number);
  if (!e164) return { error: 'Enter the number to move, with area code' };
  if (!/^\+1\d{10}$/.test(e164)) return { error: 'Only US and Canada numbers can be moved here' };
  const v = { e164, current_carrier: text(input.current_carrier, 80), account_name: text(input.account_name, 120), service_address: text(input.service_address, 240), loa_name: text(input.loa_name, 120) };
  if (!v.current_carrier) return { error: 'Name the carrier the number is with now' };
  if (!v.account_name) return { error: 'Enter the name on the account at that carrier' };
  if (!v.service_address) return { error: 'Enter the service address on the account' };
  const secret = {};
  const acct = text(input.account_number, 60); const pin = text(input.pin, 20);
  if (acct) secret.account_number = acct;
  if (pin) { if (!/^[A-Za-z0-9]{1,20}$/.test(pin)) return { error: 'The PIN is letters and numbers only' }; secret.pin = pin; }
  v.secret = Object.keys(secret).length ? secret : null;
  v.target_date = null;
  if (input.target_date) {
    const d = String(input.target_date).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`)) || new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) !== d) return { error: 'Use a date like 2026-12-15' };
    v.target_date = d;
  }
  if (requireLoa && !v.loa_name) return { error: 'Type your full name to authorize the move (letter of authorization)' };
  return { value: v };
}
// Words the carrier or Twilio uses -> ours. An unknown word stays in_review, never completed.
export function portStateFrom(word) {
  const w = String(word ?? '').toLowerCase().replace(/[\s-]/g, '_');
  if (['port_in_completed', 'completed', 'complete', 'ported', 'success'].includes(w)) return 'completed';
  if (['port_in_rejected', 'rejected', 'failed', 'exception', 'denied'].includes(w)) return 'rejected';
  if (['port_in_canceled', 'port_in_cancelled', 'canceled', 'cancelled'].includes(w)) return 'cancelled';
  if (['port_in_scheduled', 'scheduled', 'foc_date_confirmed', 'foc_received'].includes(w)) return 'scheduled';
  if (['port_in_submitted', 'submitted', 'draft_submitted'].includes(w)) return 'submitted';
  return 'in_review';
}

// ---------- A2P 10DLC filing (GHL-131) ----------
export const A2P_USE_CASES = ['2FA', 'ACCOUNT_NOTIFICATION', 'CUSTOMER_CARE', 'DELIVERY_NOTIFICATION', 'FRAUD_ALERT', 'HIGHER_EDUCATION', 'LOW_VOLUME', 'MARKETING', 'MIXED', 'POLLING_VOTING', 'PUBLIC_SERVICE_ANNOUNCEMENT', 'SECURITY_ALERT'];
const SID = (prefix) => new RegExp(`^${prefix}[0-9a-f]{32}$`, 'i');
// Brand: the two Trust Hub bundles that Twilio's own Trust Hub issues. RankHub files the brand; it does not make the bundles.
export function cleanBrandFiling(input = {}) {
  const cp = text(input.customer_profile_sid, 40); const ap = text(input.a2p_profile_sid, 40);
  if (!SID('BU').test(cp)) return { error: 'The customer profile bundle SID looks like BU followed by 32 letters and digits (from Twilio Trust Hub)' };
  if (!SID('BU').test(ap)) return { error: 'The A2P profile bundle SID looks like BU followed by 32 letters and digits (from Twilio Trust Hub)' };
  return { value: { customer_profile_sid: cp, a2p_profile_sid: ap, skip_automatic_vetting: false } };
}
export function cleanCampaignFiling(input = {}) {
  const brand = text(input.brand_sid, 40); const svc = text(input.messaging_service_sid, 40);
  if (!SID('BN').test(brand)) return { error: 'The brand SID looks like BN followed by 32 letters and digits (the filed brand)' };
  if (!SID('MG').test(svc)) return { error: 'The messaging service SID looks like MG followed by 32 letters and digits' };
  const use_case = text(input.use_case, 40).toUpperCase();
  if (!A2P_USE_CASES.includes(use_case)) return { error: `Use case is one of ${A2P_USE_CASES.join(', ')}` };
  const description = text(input.description, 4096); const flow = text(input.message_flow, 2048);
  if (description.length < 40) return { error: 'Describe the campaign in at least 40 characters' };
  if (flow.length < 40) return { error: 'Explain how people opt in, in at least 40 characters' };
  const samples = (Array.isArray(input.message_samples) ? input.message_samples : String(input.message_samples ?? '').split(/\r?\n/)).map((s) => text(s, 1024)).filter(Boolean);
  if (samples.length < 1 || samples.length > 5) return { error: 'Give 1 to 5 sample messages, one per line' };
  const has = (v) => !!bool(v);
  return { value: { brand_sid: brand, messaging_service_sid: svc, use_case, description, message_flow: flow, message_samples: samples, has_embedded_links: has(input.has_embedded_links), has_embedded_phone: has(input.has_embedded_phone) } };
}

// ---------- domain transfer in (S-372) ----------
export const TRANSFER_STATES = ['draft', 'submitted', 'pending', 'completed', 'failed', 'cancelled'];
export const TRANSFER_OPEN = new Set(['submitted', 'pending']);
export function cleanEpp(v) {
  const s = String(v ?? '').trim();
  if (s.length < 4 || s.length > 80 || /[\s\u0000-\u001f\u007f]/.test(s)) return { error: 'Paste the authorization (EPP) code from the old registrar, with no spaces' };
  return { value: s };
}
export function transferStateFrom(word) {
  const w = String(word ?? '').toLowerCase().replace(/[\s-]/g, '_');
  if (/(complete|success|transferred)/.test(w) && !/(not|in_progress)/.test(w)) return 'completed';
  if (/(fail|reject|cancel|declin|expire|error)/.test(w)) return /cancel/.test(w) ? 'cancelled' : 'failed';
  if (!w) return 'pending';
  return 'pending';
}
