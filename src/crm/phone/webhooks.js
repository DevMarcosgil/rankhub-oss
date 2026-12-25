// Public carrier webhooks: POST /hooks/phone/<32 hex number token>/<kind>. No session and no CSRF; the credential is the carrier's
// signature (X-Twilio-Signature, HMAC-SHA1 of the full URL + POST fields, checked against the project's own auth token) and the
// URL carries only the number's random token, never a phone number or a name. Unsigned, badly signed, unknown-token and
// switched-off requests all get the same plain 404/403 and do nothing.
import { one } from '../../db.js';
import { config } from '../../config.js';
import { providerFor } from './provider.js';
import * as M from './messages.js';
import * as C from './calls.js';
import * as T from './twiml.js';

export const TOKEN = /^[a-f0-9]{32}$/;
export const KINDS = ['sms', 'voice', 'status', 'ivr', 'dial', 'voicemail', 'whisper', 'recording', 'bridge', 'drop', 'ai', 'client'];
export const MAX_BODY = 65536;
const KIND_SET = new Set(KINDS);
const XML = new Set(['sms', 'voice', 'ivr', 'dial', 'voicemail', 'whisper', 'bridge', 'drop', 'ai', 'client']);
export const isXml = (kind) => XML.has(kind);

// The URL the carrier signed: our configured public address + the exact path and query it requested.
export function signedUrl(rawUrl) { return `${String(config.appUrl || '').replace(/\/+$/, '')}${rawUrl}`; }

async function numberByToken(token) {
  // workspace_id>0 keeps this lookup inside the scope gate: the token itself is the secret that selects the workspace.
  return one("SELECT * FROM crm_phone_numbers WHERE token=? AND workspace_id>0 AND status='active'", [token]);
}

// params: parsed form fields (strings). Returns { status, xml?: string, json?: object }.
export async function handle(kind, token, { rawUrl, params, query, signature }) {
  if (!TOKEN.test(String(token || '')) || !KIND_SET.has(kind)) return { status: 404, json: { error: 'not_found' } };
  if (!config.crm?.twilioEnabled) return { status: 404, json: { error: 'not_found' } };
  const number = await numberByToken(token);
  if (!number) return { status: 404, json: { error: 'not_found' } };
  const provider = await providerFor(number.workspace_id, number.project_id);
  if (!provider) return { status: 404, json: { error: 'not_found' } };
  if (!params || typeof params !== 'object' || Array.isArray(params)) return { status: 400, json: { error: 'bad_request' } };
  if (!provider.validateWebhook({ url: signedUrl(rawUrl), params, signature })) return { status: 403, json: { error: 'bad_signature' } };
  const wrap = (r) => (r.twiml !== undefined ? { status: r.status, xml: r.twiml } : { status: r.status, json: r.body });
  try {
    switch (kind) {
      case 'sms': { const r = await M.receiveText(number, params); return { status: r.status, xml: T.empty() }; }
      case 'status': return wrap(params.CallSid ? await C.callStatus(number, params) : await M.messageStatus(number, params));
      case 'voice':
        if (config.crm.voiceBridge && number.route === 'voice_ai') {
          const { matchesLine } = await import('../../ai/twilio-voice.js');
          if (!await matchesLine(number, params)) return { status: 403, json: { error: 'bad_line' } };
        }
        if (query?.voice_step !== undefined) {
          if (!config.crm.voiceBridge) return { status: 200, xml: T.response(T.hangup()) };
          const { continueCall } = await import('../../ai/twilio-voice.js');
          return { status: 200, xml: await continueCall(number, params, query.voice_step) };
        }
        return wrap(await C.inboundVoice(number, params));
      case 'ivr': return wrap(await C.ivrStep(number, params, query || {}));
      case 'dial': return wrap(await C.dialStatus(number, params));
      case 'voicemail': return wrap(await C.voicemailDone());
      case 'whisper': return wrap(await C.whisper(number));
      case 'recording': return wrap(await C.recordingStatus(number, params, query || {}));
      case 'bridge': return wrap(await C.bridge(number, params));
      case 'drop': return wrap(await C.dropMessage(number, params));
      case 'ai': return wrap(await C.aiOutbound(number, params));
      case 'client': return wrap(await C.clientVoice(number, params));
      default: return { status: 404, json: { error: 'not_found' } };
    }
  } catch (e) {
    if (XML.has(kind) && kind !== 'sms') return { status: 200, xml: T.response(T.say('Sorry, something went wrong. Please try again later.'), T.hangup()), error: e };
    return { status: 500, json: { error: 'could_not_record' }, error: e };
  }
}
