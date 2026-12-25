// Twilio implementation of the telephony provider interface (src/crm/phone/provider.js). REST over fetch, no SDK.
// STATUS: built-needs-key. No Twilio credentials exist yet, so none of this has run against the live API; the request shapes
// follow Twilio's public REST docs and are exercised in tests against an injected fetch. Credentials come from the project's
// sealed "twilio" connection and are passed in; this file never reads the environment and never logs or returns a secret.
import crypto from 'node:crypto';
import { verifySignature } from './rules.js';

export class ProviderError extends Error {
  constructor(message, { status = 0, code = '' } = {}) { super(message); this.status = status; this.code = code; }
}

const API = 'https://api.twilio.com/2010-04-01';
const MESSAGING = 'https://messaging.twilio.com/v1';
const LOOKUPS = 'https://lookups.twilio.com/v2';
const NUMBERS = 'https://numbers.twilio.com/v1';
const b64url = (b) => Buffer.from(b).toString('base64url');

export function createTwilio(creds, { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  const sid = String(creds?.account_sid || '');
  const token = String(creds?.auth_token || '');
  if (!/^AC[0-9a-f]{32}$/i.test(sid) || !token) throw new ProviderError('Twilio account SID and auth token are required');
  const auth = `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;

  async function call(method, url, form) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const body = form ? new URLSearchParams(form.flatMap(([k, v]) => (v === undefined || v === null || v === '' ? [] : [[k, String(v)]]))).toString() : undefined;
      const res = await fetchImpl(url, { method, headers: { Authorization: auth, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, body, signal: ctl.signal });
      if (res.status === 204) return {};
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new ProviderError(String(json.message || `Twilio returned ${res.status}`).slice(0, 300), { status: res.status, code: String(json.code || '') });
      return json;
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      throw new ProviderError(e.name === 'AbortError' ? 'Twilio did not answer in time' : `Could not reach Twilio: ${e.message}`.slice(0, 300));
    } finally { clearTimeout(timer); }
  }
  const acct = (path) => `${API}/Accounts/${sid}/${path}`;
  const pairs = (o) => Object.entries(o);

  return {
    name: 'twilio',

    async searchNumbers({ country = 'US', type = 'local', areaCode, contains, limit = 10 } = {}) {
      const kind = type === 'toll_free' ? 'TollFree' : 'Local';
      const qs = new URLSearchParams({ SmsEnabled: 'true', VoiceEnabled: 'true', PageSize: String(Math.min(30, Math.max(1, limit))) });
      if (areaCode && kind === 'Local') qs.set('AreaCode', String(areaCode).replace(/\D/g, '').slice(0, 3));
      if (contains) qs.set('Contains', String(contains).replace(/[^\d*]/g, '').slice(0, 10));
      const r = await call('GET', `${acct(`AvailablePhoneNumbers/${encodeURIComponent(String(country).slice(0, 2).toUpperCase())}/${kind}.json`)}?${qs}`);
      return (r.available_phone_numbers || []).map((n) => ({ e164: n.phone_number, locality: n.locality || '', region: n.region || '', capabilities: ['sms', 'mms', 'voice'].filter((c) => n.capabilities?.[c.toUpperCase()] ?? n.capabilities?.[c]) }));
    },
    async buyNumber({ e164, smsUrl, voiceUrl, statusUrl, label }) {
      const r = await call('POST', acct('IncomingPhoneNumbers.json'), pairs({ PhoneNumber: e164, SmsUrl: smsUrl, SmsMethod: 'POST', VoiceUrl: voiceUrl, VoiceMethod: 'POST', StatusCallback: statusUrl, StatusCallbackMethod: 'POST', FriendlyName: label }));
      return { sid: r.sid, e164: r.phone_number || e164 };
    },
    async configureNumber({ sid: numberSid, smsUrl, voiceUrl, statusUrl }) {
      await call('POST', acct(`IncomingPhoneNumbers/${encodeURIComponent(numberSid)}.json`), pairs({ SmsUrl: smsUrl, SmsMethod: 'POST', VoiceUrl: voiceUrl, VoiceMethod: 'POST', StatusCallback: statusUrl, StatusCallbackMethod: 'POST' }));
      return { ok: true };
    },
    async releaseNumber(numberSid) { await call('DELETE', acct(`IncomingPhoneNumbers/${encodeURIComponent(numberSid)}.json`)); return { ok: true }; },

    // channel 'sms' (also MMS when mediaUrls are given) or 'whatsapp'. A messaging service can send instead of a number.
    async sendMessage({ from, to, body, mediaUrls = [], channel = 'sms', statusCallback, messagingServiceSid }) {
      const wa = channel === 'whatsapp';
      const form = [['To', wa ? `whatsapp:${to}` : to], ['Body', body], ['StatusCallback', statusCallback]];
      if (messagingServiceSid && !wa) form.push(['MessagingServiceSid', messagingServiceSid]); else form.push(['From', wa ? `whatsapp:${from}` : from]);
      for (const u of mediaUrls.slice(0, 10)) form.push(['MediaUrl', u]);
      const r = await call('POST', acct('Messages.json'), form);
      return { sid: r.sid, status: r.status || 'queued', segments: Number(r.num_segments) || 0 };
    },
    async startCall({ from, to, url, statusCallback, record = false, machineDetection = false, timeout = 30 }) {
      const form = [['To', to], ['From', from], ['Url', url], ['Method', 'POST'], ['Timeout', timeout]];
      if (statusCallback) form.push(['StatusCallback', statusCallback], ['StatusCallbackMethod', 'POST'], ['StatusCallbackEvent', 'initiated'], ['StatusCallbackEvent', 'ringing'], ['StatusCallbackEvent', 'answered'], ['StatusCallbackEvent', 'completed']);
      if (record) form.push(['Record', 'true']);
      if (machineDetection) form.push(['MachineDetection', 'DetectMessageEnd']);
      const r = await call('POST', acct('Calls.json'), form);
      return { sid: r.sid, status: r.status || 'queued' };
    },
    async hangupCall(callSid) { await call('POST', acct(`Calls/${encodeURIComponent(callSid)}.json`), [['Status', 'completed']]); return { ok: true }; },
    // One finished call, read back: status, length and what the carrier charged (price is a negative decimal string
    // in price_unit, and is null until the carrier settles it). Used by call tracking (CALL_TRACKING) for cost per
    // won job; read-only, never charged for.
    async getCall(callSid) {
      const r = await call('GET', acct(`Calls/${encodeURIComponent(callSid)}.json`));
      return { sid: r.sid || callSid, status: r.status || '', duration_sec: Number(r.duration) || 0, price: r.price ?? null, price_unit: r.price_unit || '' };
    },
    // Send a live call somewhere new (transfer): Twilio fetches TwiML from `url`.
    async redirectCall(callSid, url) { await call('POST', acct(`Calls/${encodeURIComponent(callSid)}.json`), [['Url', url], ['Method', 'POST']]); return { ok: true }; },

    // Browser softphone: a short-lived access token with a voice grant. Needs an API key and a TwiML app.
    voiceAccessToken({ identity, ttl = 3600 }) {
      if (!creds.api_key_sid || !creds.api_key_secret || !creds.twiml_app_sid) throw new ProviderError('The softphone needs a Twilio API key and a TwiML app (Settings > Phone)');
      const now = Math.floor(Date.now() / 1000);
      const header = { typ: 'JWT', alg: 'HS256', cty: 'twilio-fpa;v=1' };
      const payload = { jti: `${creds.api_key_sid}-${now}`, iss: creds.api_key_sid, sub: sid, iat: now, exp: now + Math.min(3600, Math.max(60, ttl)),
        grants: { identity: String(identity).slice(0, 60), voice: { incoming: { allow: true }, outgoing: { application_sid: creds.twiml_app_sid } } } };
      const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
      return { token: `${data}.${crypto.createHmac('sha256', creds.api_key_secret).update(data).digest('base64url')}`, identity: payload.grants.identity, expires_at: payload.exp };
    },

    // Registration status (A2P 10DLC). Read-only: RankHub shows what Twilio reports.
    async getBrandStatus(brandSid) {
      const r = await call('GET', `${MESSAGING}/a2p/BrandRegistrations/${encodeURIComponent(brandSid)}`);
      return { status: r.status || '', failure_reason: r.failure_reason || r.errors?.[0]?.description || '', score: r.brand_score ?? null };
    },
    async getCampaignStatus(messagingServiceSid) {
      const r = await call('GET', `${MESSAGING}/Services/${encodeURIComponent(messagingServiceSid)}/Compliance/Usa2p`);
      const c = (r.compliance || r.us_app_to_person || [])[0];
      return c ? { status: c.campaign_status || '', sid: c.sid || '', failure_reason: (c.errors || [])[0]?.description || '' } : { status: '', sid: '', failure_reason: '' };
    },

    // W2.5 (D-A1-103, D-A1-109): carrier lookup of one number. BILLED per field by Twilio, so callers gate it (CRM_NUMBER_LOOKUP + the workspace switch + a daily cap).
    async lookupNumber({ e164, fields = ['line_type_intelligence', 'caller_name', 'sms_pumping_risk'] }) {
      const allowed = ['line_type_intelligence', 'caller_name', 'sms_pumping_risk'];
      const f = fields.filter((x) => allowed.includes(x));
      return call('GET', `${LOOKUPS}/PhoneNumbers/${encodeURIComponent(e164)}${f.length ? `?Fields=${f.join(',')}` : ''}`);
    },
    // W2.5 (D-A1-110): hand a number to a sub-account of the same Twilio account family (Twilio allows this only inside one family).
    async moveNumberToAccount({ sid: numberSid, toAccountSid }) {
      if (!/^AC[0-9a-f]{32}$/i.test(String(toAccountSid))) throw new ProviderError('The target Twilio account SID is not valid');
      await call('POST', acct(`IncomingPhoneNumbers/${encodeURIComponent(numberSid)}.json`), [['AccountSid', toAccountSid]]);
      return { ok: true };
    },
    // W2.5 (GHL-131): file the A2P brand and campaign. The two Trust Hub bundles must already exist in the Twilio account.
    async submitBrand({ customer_profile_sid, a2p_profile_sid, skip_automatic_vetting = false }) {
      const r = await call('POST', `${MESSAGING}/a2p/BrandRegistrations`, [['CustomerProfileBundleSid', customer_profile_sid], ['A2PProfileBundleSid', a2p_profile_sid], ['BrandType', 'STANDARD'], ['SkipAutomaticSecVet', skip_automatic_vetting ? 'true' : 'false']]);
      return { sid: r.sid, status: r.status || 'PENDING' };
    },
    async submitCampaign({ brand_sid, messaging_service_sid, use_case, description, message_flow, message_samples, has_embedded_links, has_embedded_phone }) {
      const form = [['BrandRegistrationSid', brand_sid], ['Description', description], ['MessageFlow', message_flow], ['UsAppToPersonUsecase', use_case], ['HasEmbeddedLinks', has_embedded_links ? 'true' : 'false'], ['HasEmbeddedPhone', has_embedded_phone ? 'true' : 'false']];
      for (const m of message_samples.slice(0, 5)) form.push(['MessageSamples', m]);
      const r = await call('POST', `${MESSAGING}/Services/${encodeURIComponent(messaging_service_sid)}/Compliance/Usa2p`, form);
      return { sid: r.sid, status: r.campaign_status || 'IN_PROGRESS' };
    },
    // W2.5 (D-A1-110): read-only status of a port-in the owner filed in Twilio.
    async getPortStatus(portSid) {
      const r = await call('GET', `${NUMBERS}/Porting/PortIn/${encodeURIComponent(portSid)}`);
      return { status: r.port_in_request_status || r.status || '', sid: r.port_in_request_sid || portSid, target_date: r.target_port_in_date || '', failure_reason: String(r.notes || r.errors?.[0]?.message || '').slice(0, 255) };
    },

    validateWebhook({ url, params, signature }) { return verifySignature(token, url, params, signature); },
  };
}
