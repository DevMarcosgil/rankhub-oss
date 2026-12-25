// src/security/telephony-and-sms-guard.js
// Defensive guard for Twilio SMS, Voice, WhatsApp, and Receptionist surfaces
// (src/crm/phone/twilio.js, src/crm/phone/rules.js, src/routes/phone-hooks.js, src/field/receptionist.js).
// Prevents forged Twilio webhooks, international SMS pumping / toll fraud, TwiML XML injection,
// and TCPA opt-out violations. Node 22 ESM, zero external deps.

import crypto from 'node:crypto';

const E164_RE = /^\+[1-9]\d{7,14}$/;
const BLOCKED_NANP_AREA_CODES = new Set(['900', '976']);

export function verifyTwilioSignature({ authToken, canonicalUrl, params = {}, signature = '' } = {}) {
  if (!authToken || typeof authToken !== 'string') {
    return { ok: false, reason: 'Missing Twilio authToken (fail-closed)' };
  }
  if (!canonicalUrl || typeof canonicalUrl !== 'string' || !/^https:\/\//i.test(canonicalUrl)) {
    return { ok: false, reason: 'canonicalUrl must be an explicit HTTPS URL (never trust raw Host header)' };
  }
  if (!signature || typeof signature !== 'string') {
    return { ok: false, reason: 'Missing X-Twilio-Signature header' };
  }

  let data = canonicalUrl;
  if (params && typeof params === 'object') {
    const keys = Object.keys(params).sort();
    for (const k of keys) {
      data += k + String(params[k] ?? '');
    }
  }

  const expectedB64 = crypto.createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
  const a = Buffer.from(expectedB64, 'utf8');
  const b = Buffer.from(signature.trim(), 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'Invalid Twilio HMAC-SHA1 signature' };
  }
  return { ok: true };
}

export function validateE164PhoneNumber(raw, {
  allowedCountryPrefixes = ['+1'],
  blockPremiumNanp = true,
} = {}) {
  const cleaned = String(raw || '').trim().replace(/[\s()-]/g, '');
  if (!E164_RE.test(cleaned)) {
    return { ok: false, error: 'Phone number must be valid E.164 format (e.g. +18595550100)' };
  }
  if (Array.isArray(allowedCountryPrefixes) && allowedCountryPrefixes.length > 0) {
    const matched = allowedCountryPrefixes.some((p) => cleaned.startsWith(String(p)));
    if (!matched) {
      return { ok: false, error: `Destination country prefix not permitted for this workspace (toll-fraud guard)` };
    }
  }
  if (blockPremiumNanp && cleaned.startsWith('+1') && cleaned.length === 12) {
    const areaCode = cleaned.slice(2, 5);
    if (BLOCKED_NANP_AREA_CODES.has(areaCode)) {
      return { ok: false, error: `Premium-rate NANP area code ${areaCode} is blocked` };
    }
  }
  return { ok: true, e164: cleaned };
}

export function escapeTwimlText(text, { maxLen = 1000 } = {}) {
  const s = String(text ?? '').slice(0, maxLen);
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function assertSafeTwimlActionUrl(rawUrl, { allowedHosts = ['ops.example.com', 'verticalagent.app'] } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: 'Empty TwiML URL' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'Malformed TwiML URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'TwiML action/media URL must use HTTPS' };
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = allowedHosts.map((h) => String(h || '').trim().toLowerCase());
  if (!allowed.includes(host)) {
    return { ok: false, error: `TwiML URL host "${host}" is not in the verified allowlist` };
  }
  return { ok: true, url: parsed.toString() };
}

export function checkSmsDispatchPolicy({
  to,
  optOutNumbers = [],
  workspaceSentToday = 0,
  dailyCap = 500,
  allowedCountryPrefixes = ['+1'],
} = {}) {
  const numRes = validateE164PhoneNumber(to, { allowedCountryPrefixes });
  if (!numRes.ok) return { allowed: false, reason: numRes.error };

  const optOutSet = new Set(optOutNumbers.map((n) => String(n || '').trim()));
  if (optOutSet.has(numRes.e164)) {
    return { allowed: false, reason: 'Recipient has opted out (TCPA STOP suppression)' };
  }
  if (Number(workspaceSentToday) >= Number(dailyCap)) {
    return { allowed: false, reason: `Workspace daily SMS cap reached (${dailyCap})` };
  }
  return { allowed: true, e164: numRes.e164 };
}
