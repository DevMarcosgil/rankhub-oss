// Telephony provider interface for RankHub (lane 16). One interface, a Twilio implementation (twilio.js) and a fake for tests.
//
// A provider is a plain object:
//   name
//   searchNumbers({ country, type: 'local'|'toll_free', areaCode, contains, limit }) -> [{ e164, locality, region, capabilities }]
//   buyNumber({ e164, smsUrl, voiceUrl, statusUrl, label })        -> { sid, e164 }              (spends money)
//   configureNumber({ sid, smsUrl, voiceUrl, statusUrl })          -> { ok }
//   releaseNumber(sid)                                             -> { ok }
//   sendMessage({ from, to, body, mediaUrls, channel: 'sms'|'whatsapp', statusCallback, messagingServiceSid }) -> { sid, status, segments }
//   startCall({ from, to, url, statusCallback, record, machineDetection, timeout }) -> { sid, status }
//   hangupCall(sid), redirectCall(sid, url)                        -> { ok }
//   getCall(sid)                                                   -> { sid, status, duration_sec, price, price_unit }  (read-only)
//   voiceAccessToken({ identity, ttl })                            -> { token, identity, expires_at }   (browser softphone)
//   getBrandStatus(sid), getCampaignStatus(messagingServiceSid)    -> { status, failure_reason, ... }
//   validateWebhook({ url, params, signature })                    -> boolean
//
// Nothing in the CRM imports Twilio directly: it asks providerFor(workspaceId, projectId). That returns null (feature off)
// unless CRM_TWILIO_ENABLED=1 and the project has a Twilio connection. Tests call setProviderFactory(fakeFactory).
import crypto from 'node:crypto';
import { one } from '../../db.js';
import { config } from '../../config.js';
import { unseal } from '../../vault.js';
import { createTwilio } from './twilio.js';
import { verifySignature, twilioSignature } from './rules.js';

let factory = null; // tests
export function setProviderFactory(fn) { factory = fn || null; }

// The sealed connection saved by Settings > Phone. Returns null when absent or unreadable. Never logged, never returned to a page.
export async function getCredentials(workspaceId, projectId) {
  const row = await one("SELECT encrypted_config FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='twilio'", [workspaceId, projectId]);
  if (!row) return null;
  try {
    const c = unseal(row.encrypted_config, `${workspaceId}:${projectId}:twilio`);
    return c && c.account_sid && c.auth_token ? c : null;
  } catch { return null; }
}

export async function providerFor(workspaceId, projectId) {
  if (!config.crm?.twilioEnabled) return null;
  const creds = await getCredentials(workspaceId, projectId);
  if (!creds) return null;
  if (factory) return factory(creds, { workspaceId, projectId });
  return createTwilio(creds);
}
export async function hasCredentials(workspaceId, projectId) { return !!(await getCredentials(workspaceId, projectId)); }

// Texting is configured for a project when the telephony flag is on OR a Twilio connection is saved for it
// (Marcos turned texting on, Nov 29 2026). Configured is not the same as sendable: the phone gate (rules.js) still
// decides per send - send switch, workspace SMS-live switch, an active number, consent, quiet hours - and a draft
// through a closed gate is blocked with its reason, never shown as sent. Unconfigured is what callers refuse with:
// nothing is even drafted, because there is no account the text could ever leave from.
export async function textingConfigured(workspaceId, projectId) {
  return !!config.crm?.twilioEnabled || !!(await getCredentials(workspaceId, projectId));
}
// The one refusal text every text surface shows while unconfigured: what is missing, and what to do instead.
export const TEXTING_NOT_CONFIGURED = 'Texting is not configured for this project yet. Connect Twilio in Settings > Phone, turn on the workspace texting switch (Phone > Switches) and make sure an active texting-capable number exists. Send by email or copy the link until then.';

// ---------- fake provider (tests only) ----------
// Records every call in .log, hands out predictable SIDs, and validates webhooks with the real HMAC check against a known token, so tests sign requests with twilioSignature().
let fakePortStatus = 'port_in_in_progress';
export const setFakePortStatus = (w) => { fakePortStatus = w; };
export function createFake({ authToken = 'fake-auth-token', fail = null } = {}) {
  const log = [];
  let n = 0;
  const sid = (p) => `${p}${String(++n).padStart(32, '0')}`;
  const hit = (name, args) => { log.push({ name, args }); if (fail && fail === name) throw new Error(`fake ${name} failed`); };
  return {
    name: 'fake', log, authToken,
    async searchNumbers(a) { hit('searchNumbers', a); return [{ e164: '+15025550111', locality: 'Louisville', region: 'KY', capabilities: ['sms', 'mms', 'voice'] }]; },
    async buyNumber(a) { hit('buyNumber', a); return { sid: sid('PN'), e164: a.e164 }; },
    async configureNumber(a) { hit('configureNumber', a); return { ok: true }; },
    async releaseNumber(s) { hit('releaseNumber', s); return { ok: true }; },
    async sendMessage(a) { hit('sendMessage', a); return { sid: sid('SM'), status: 'queued', segments: 1 }; },
    async startCall(a) { hit('startCall', a); return { sid: sid('CA'), status: 'queued' }; },
    async hangupCall(s) { hit('hangupCall', s); return { ok: true }; },
    async getCall(s) { hit('getCall', s); return { sid: s, status: 'completed', duration_sec: 60, price: '-0.02', price_unit: 'USD' }; },
    async redirectCall(s, u) { hit('redirectCall', { s, u }); return { ok: true }; },
    voiceAccessToken(a) { hit('voiceAccessToken', a); return { token: crypto.randomBytes(8).toString('hex'), identity: a.identity, expires_at: 0 }; },
    async getBrandStatus(s) { hit('getBrandStatus', s); return { status: 'APPROVED', failure_reason: '', score: null }; },
    async getCampaignStatus(s) { hit('getCampaignStatus', s); return { status: 'IN_PROGRESS', sid: 'QE1', failure_reason: '' }; },
    async lookupNumber(a) { hit('lookupNumber', a); const t = String(a.e164).slice(-4); return { valid: !String(a.e164).endsWith('0000'), line_type_intelligence: { type: t === '1111' ? 'landline' : 'mobile', carrier_name: 'Fake Carrier' }, caller_name: { caller_name: t === '2222' ? 'ACME ROOFING' : null, caller_type: t === '2222' ? 'BUSINESS' : null }, sms_pumping_risk: { sms_pumping_risk_score: t === '9999' ? 90 : 10 } }; },
    async moveNumberToAccount(a) { hit('moveNumberToAccount', a); return { ok: true }; },
    async submitBrand(a) { hit('submitBrand', a); return { sid: `BN${String(++n).padStart(32, '0')}`, status: 'PENDING' }; },
    async submitCampaign(a) { hit('submitCampaign', a); return { sid: `QE${String(++n).padStart(32, '0')}`, status: 'IN_PROGRESS' }; },
    async getPortStatus(s) { hit('getPortStatus', s); return { status: fakePortStatus, sid: s, target_date: '', failure_reason: '' }; },
    validateWebhook({ url, params, signature }) { return verifySignature(authToken, url, params, signature); },
  };
}
export const fakeSignature = (authToken, url, params) => twilioSignature(authToken, url, params);
