// Phone System rules (pure: no database, no network). Unit-tested in test/crm.phone.pure.test.js.
import crypto from 'node:crypto';

// ---------- numbers ----------
export function toE164(raw) {
  const s = String(raw ?? '').replace(/^whatsapp:/i, '').trim();
  const digits = s.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return s.startsWith('+') && digits.length >= 8 && digits.length <= 15 ? `+${digits}` : '';
}
export const isWhatsApp = (raw) => /^whatsapp:/i.test(String(raw ?? ''));
export const digitsTail = (raw, n = 10) => String(raw ?? '').replace(/\D/g, '').slice(-n);
// Display for staff (+15025550123 -> (502) 555-0123). Other countries show as typed.
export function pretty(e164) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(e164 || ''));
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : String(e164 || '');
}
// Local presence dialing (GHL-771): call from the workspace number whose area code matches the contact's; else the default.
export function pickLocalPresence(numbers, toE164Number, fallbackId = null, capability = 'voice') {
  const active = numbers.filter((n) => n.status === 'active' && String(n.capabilities || '').split(',').includes(capability));
  const area = /^\+1(\d{3})/.exec(toE164Number || '')?.[1];
  const match = area && active.find((n) => new RegExp(`^\\+1${area}`).test(n.e164));
  return match || active.find((n) => String(n.id) === String(fallbackId)) || active[0] || null;
}

// ---------- switches ----------
// A text, call or WhatsApp message leaves the building only when ALL of these hold. Each failure returns its own plain reason.
export const CHANNEL_SWITCH = { sms: 'sms_live', mms: 'sms_live', call: 'voice_live', whatsapp: 'whatsapp_live' };
export function gate(channel, { twilioEnabled, sendEnabled = true, switches = {}, hasCreds, hasNumber }) {
  const key = CHANNEL_SWITCH[channel];
  if (!key) return { on: false, reason: 'Unknown channel' };
  if (channel !== 'call' && !sendEnabled) return { on: false, reason: 'Sending is off. Messages are saved as drafts.' };
  if (!twilioEnabled) return { on: false, reason: "Phone calling isn't connected yet" };
  if (!hasCreds) return { on: false, reason: 'No Twilio connection for this project (Settings > Phone)' };
  if (!Number(switches[key])) return { on: false, reason: `${channel === 'call' ? 'Calling' : channel === 'whatsapp' ? 'WhatsApp' : 'SMS'} is not live for this workspace (Phone > Switches)` };
  if (!hasNumber) return { on: false, reason: 'No active phone number on this project' };
  return { on: true, reason: '' };
}

// ---------- Twilio request signature ----------
// https://www.twilio.com/docs/usage/security#validating-requests : HMAC-SHA1 over the full URL plus every POST parameter
// (name then value, sorted by name), base64. Compared in constant time.
export function twilioSignature(authToken, url, params = {}) {
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + (Array.isArray(params[k]) ? params[k].join('') : params[k] ?? ''), String(url));
  return crypto.createHmac('sha1', String(authToken)).update(Buffer.from(data, 'utf8')).digest('base64');
}
export function verifySignature(authToken, url, params, header) {
  if (!authToken || typeof header !== 'string' || header.length < 20 || header.length > 100) return false;
  const want = Buffer.from(twilioSignature(authToken, url, params));
  const got = Buffer.from(header);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

// ---------- inbound text keywords (carrier rules) ----------
const STOP = new Set(['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'revoke', 'optout']);
export function keywordOf(body) {
  const w = String(body ?? '').trim().toLowerCase().replace(/[^a-z]/g, '');
  if (STOP.has(w)) return 'stop';
  if (w === 'start' || w === 'unstop') return 'start';
  if (w === 'help' || w === 'info') return 'help';
  return null;
}

// ---------- SMS length ----------
const GSM = new Set([...`@£$¥èéùìòÇ
Øø
ÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà^{}\[~]|€`]);
export function segmentInfo(text) {
  const s = String(text ?? '');
  const gsm = [...s].every((c) => GSM.has(c) || c.charCodeAt(0) === 13);
  const len = [...s].length;
  const single = gsm ? 160 : 70; const multi = gsm ? 153 : 67;
  return { encoding: gsm ? 'GSM-7' : 'UCS-2', length: len, segments: len === 0 ? 0 : len <= single ? 1 : Math.ceil(len / multi) };
}

// ---------- call status ----------
// A call is "missed" when we were the callee and nobody spoke with the caller: it never reached a person (no one answered the
// forwarded leg, the caller hung up in the menu or left a voicemail). Calls handled by Voice AI count as answered.
export function isMissed({ direction, status, is_voicemail = 0, answered = false }) {
  if (direction !== 'inbound') return false;
  if (['no-answer', 'busy', 'failed', 'canceled'].includes(status)) return true;
  if (is_voicemail) return true;
  return status === 'completed' && !answered;
}

// D-A2-065: a number that forwards to itself, or to another RankHub number that forwards straight back, loops the call.
// `others` = the other numbers in the same project (released ones are ignored). Returns null or { self, e164, display }.
export function forwardLoop(number, others = []) {
  const fwd = (n) => (n.route === 'forward' || n.route === 'ring_user') && !!n.forward_to;
  if (!number || !fwd(number)) return null;
  if (number.forward_to === number.e164) return { self: true, e164: number.e164, display: pretty(number.e164) };
  const back = others.find((o) => o.id !== number.id && o.status !== 'released' && o.e164 === number.forward_to && fwd(o) && o.forward_to === number.e164);
  return back ? { self: false, e164: back.e164, display: pretty(back.e164) } : null;
}
export const loopWarning = (loop) => (!loop ? '' : loop.self ? 'This number forwards to itself. Calls would loop.' : `This number forwards to ${loop.display}, which forwards back here. Calls would loop.`);

// ---------- registrations (A2P / 10DLC, CNAM, SHAKEN/STIR, ...) ----------
export const REG_KINDS = {
  a2p_brand: 'A2P brand', a2p_campaign: 'A2P campaign', cnam: 'CNAM caller name', shaken_stir: 'SHAKEN/STIR attestation',
  voice_integrity: 'Voice Integrity', caller_id: 'Verified caller ID', regulatory_bundle: 'Regulatory and address bundle', uk_kyc: 'UK KYC', port_in: 'Number port-in',
};
export const PER_NUMBER_KINDS = new Set(['cnam', 'shaken_stir', 'voice_integrity', 'caller_id', 'port_in']);
export const REG_STATUSES = ['not_started', 'draft', 'submitted', 'pending', 'approved', 'rejected', 'failed'];
// Provider words -> ours. Unknown words are kept as 'pending' with the provider's word in details, never as 'approved'.
export function regStatusFrom(word) {
  const w = String(word ?? '').toLowerCase().replace(/[\s-]/g, '_');
  if (['approved', 'verified', 'registered', 'twilio_approved', 'active', 'in_use'].includes(w)) return 'approved';
  if (['rejected', 'twilio_rejected', 'denied'].includes(w)) return 'rejected';
  if (['failed', 'error'].includes(w)) return 'failed';
  if (['draft'].includes(w)) return 'draft';
  if (['pending', 'in_review', 'pending_review', 'unverified', 'in_progress', 'submitted', 'pending_review_by_carrier', 'pending_registration'].includes(w)) return 'pending';
  return 'pending';
}
export function cleanCnam(v) {
  const s = String(v ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9 .&'-]{0,15}$/.test(s)) throw new Error('A caller name is up to 15 letters, numbers or spaces');
  return s;
}

// ---------- call reporting ----------
// rows: crm_call_sessions joined with number label / tracking_source. Groups by source (tracking_source, else the number label).
export const sourceKey = (r) => r.tracking_source || r.label || r.e164 || 'Unknown';
export function groupBySource(rows) {
  const map = new Map();
  for (const r of rows) {
    const key = sourceKey(r);
    const g = map.get(key) || { source: key, calls: 0, answered: 0, missed: 0, voicemails: 0, seconds: 0 };
    g.calls++; g.seconds += Number(r.duration_sec) || 0;
    if (Number(r.is_voicemail)) g.voicemails++;
    if (r.status === 'missed') g.missed++; else if (Number(r.duration_sec) > 0) g.answered++;
    map.set(key, g);
  }
  return [...map.values()].sort((a, b) => b.calls - a.calls || a.source.localeCompare(b.source));
}
// Pool assignment: the same visitor key always gets the same number of the pool (dynamic number insertion).
export function poolPick(numbers, visitorKey) {
  const live = numbers.filter((n) => n.status === 'active').sort((a, b) => a.id - b.id);
  if (!live.length) return null;
  const h = crypto.createHash('sha256').update(String(visitorKey)).digest();
  return live[h.readUInt32BE(0) % live.length];
}

// ---------- MMS / WhatsApp attachments ----------
// A list (or newline / comma separated text) of https addresses, at most 10, each under 500 characters. Anything else is dropped.
export function cleanMedia(v) {
  const list = Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/);
  return [...new Set(list.map((u) => String(u).trim()).filter((u) => u.length <= 500 && /^https:\/\/[^\s"'<>]+$/.test(u)))].slice(0, 10);
}
