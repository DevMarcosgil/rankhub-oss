// Website chat widget, W2.1 (GHL parity: office hours, launcher choices, pre-chat custom fields, sound, GA4 events, ready-made
// looks, spam flags). Pure: no database, no network. Every cleaner returns { value } or { error }.
// The settings live in the widget's existing `extra` JSON column under the key "w21", beside the three keys chat-rules.js keeps.
import { cleanColor, cleanGreeting, cleanMode, cleanPosition, cleanLabel } from './chat-rules.js';

const CTRL = new RegExp('[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');
export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const DAY_LABELS = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
export const MAX_FORM_FIELDS = 5;
const KEY_RE = /^[a-z0-9_]{1,40}$/;
const WINDOW_RE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

export const EMPTY_SETTINGS = Object.freeze({
  office: { on: false, tz: 'America/New_York', days: {} },
  offline_message: '', intro: '', thanks: '',
  sms_phone: '', facebook_url: '', instagram_url: '', whatsapp_phone: '',
  fields: [], sound: false, ga4: false,
});
const fresh = () => ({ ...EMPTY_SETTINGS, office: { ...EMPTY_SETTINGS.office, days: {} }, fields: [] });

const text = (v, max, label) => {
  const s = String(v ?? '').replace(CTRL, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  return s.length > max ? { error: `${label} is up to ${max} characters` } : { value: s };
};
const flag = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);
export function validZone(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } }
// "9:00-17:00" or "09:00-17:00" -> "09:00-17:00"; blank = closed; an end before the start is refused.
export function cleanWindow(v) {
  const s = String(v ?? '').trim().replace(/\s+/g, '').replace(/^(\d):/, '0$1:').replace(/-(\d):/, '-0$1:');
  if (!s) return { value: '' };
  const m = WINDOW_RE.exec(s);
  if (!m) return { error: 'Hours look like 09:00-17:00' };
  if (Number(m[1]) * 60 + Number(m[2]) >= Number(m[3]) * 60 + Number(m[4])) return { error: 'The closing time must be after the opening time' };
  return { value: s };
}
function socialUrl(v, hosts, label) {
  const s = String(v ?? '').trim();
  if (!s) return { value: '' };
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.username || u.password || s.length > 300) return { error: `${label} must start with https://` };
    const h = u.hostname.toLowerCase();
    if (!hosts.some((x) => h === x || h.endsWith('.' + x))) return { error: `${label} must be a ${hosts[0]} address` };
    return { value: u.toString() };
  } catch { return { error: `${label} must start with https://` }; }
}
const phoneOf = (v, label) => {
  const s = String(v ?? '').trim();
  if (!s) return { value: '' };
  return /^\+?[0-9().\-\s]{7,24}$/.test(s) ? { value: s } : { error: `${label} does not look right` };
};

// input: the form fields (office_on, office_tz, office_mon ... office_sun, offline_message, intro, thanks, sms_phone, facebook_url,
// instagram_url, whatsapp_phone, form_fields, sound, ga4) or an object already in the stored shape.
export function cleanSettings(input) {
  const i = input && typeof input === 'object' ? input : {};
  const out = fresh();
  const tz = String(i.office_tz ?? i.office?.tz ?? out.office.tz).trim();
  if (!validZone(tz)) return { error: 'Choose a real time zone, like America/New_York' };
  out.office.tz = tz;
  out.office.on = flag(i.office_on ?? i.office?.on);
  for (const d of DAYS) {
    const w = cleanWindow(i[`office_${d}`] ?? i.office?.days?.[d]);
    if (w.error) return { error: `${DAY_LABELS[d]}: ${w.error}` };
    if (w.value) out.office.days[d] = w.value;
  }
  if (out.office.on && !Object.keys(out.office.days).length) return { error: 'Add hours for at least one day, or turn office hours off' };
  for (const [k, max, label] of [['offline_message', 200, 'The offline message'], ['intro', 200, 'The intro text'], ['thanks', 200, 'The thank-you message']]) {
    const t = text(i[k], max, label); if (t.error) return t; out[k] = t.value;
  }
  for (const [k, cleaner] of [['sms_phone', (v) => phoneOf(v, 'The text-message number')], ['whatsapp_phone', (v) => phoneOf(v, 'The WhatsApp number')],
    ['facebook_url', (v) => socialUrl(v, ['facebook.com', 'fb.me', 'm.me'], 'The Facebook address')], ['instagram_url', (v) => socialUrl(v, ['instagram.com', 'ig.me'], 'The Instagram address')]]) {
    const r = cleaner(i[k]); if (r.error) return r; out[k] = r.value;
  }
  const rawFields = Array.isArray(i.fields) ? i.fields : String(i.form_fields ?? '').split(/[\s,]+/);
  const keys = [];
  for (const f of rawFields) { const k = String(typeof f === 'string' ? f : f?.key ?? '').trim().toLowerCase(); if (!k) continue; if (!KEY_RE.test(k)) return { error: `"${k.slice(0, 40)}" is not a custom field key` }; if (!keys.includes(k)) keys.push(k); }
  if (keys.length > MAX_FORM_FIELDS) return { error: `Ask for up to ${MAX_FORM_FIELDS} custom fields` };
  out.fields = keys;
  out.sound = flag(i.sound); out.ga4 = flag(i.ga4);
  return { value: out };
}
export function parseSettings(extraJson) {
  try { const o = JSON.parse(extraJson || '{}'); const r = cleanSettings(o && typeof o === 'object' ? o.w21 : null); return r.value || fresh(); } catch { return fresh(); }
}

// Self-contained on purpose: the widget script embeds this function's source (Function.prototype.toString), so it may not
// reference anything outside itself. office: { on, tz, days: { mon: '09:00-17:00', ... } }. True when no hours are set.
export function officeOpen(office, nowMs) {
  if (!office || !office.on) return true;
  var parts;
  try { parts = new Intl.DateTimeFormat('en-US', { timeZone: office.tz || 'UTC', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(nowMs)); } catch (e) { return true; }
  var o = {};
  for (var i = 0; i < parts.length; i++) o[parts[i].type] = parts[i].value;
  var day = String(o.weekday || '').slice(0, 3).toLowerCase();
  var win = office.days && office.days[day];
  if (!win) return false;
  var m = /^(\d\d):(\d\d)-(\d\d):(\d\d)$/.exec(win);
  if (!m) return true;
  var now = Number(o.hour) * 60 + Number(o.minute);
  return now >= Number(m[1]) * 60 + Number(m[2]) && now < Number(m[3]) * 60 + Number(m[4]);
}

// Ready-made looks (Library tab). Our own names and values; picking one creates an ordinary widget the owner can edit.
export const PRESETS = [
  { key: 'classic', name: 'Classic blue chat', about: 'A blue bubble on the right that opens a live chat.', values: { mode: 'chat', color: '#1f6feb', position: 'right', label: '', greeting: 'Hi! How can we help?' } },
  { key: 'friendly', name: 'Friendly green help', about: 'A green button with the words "Ask us" on the left.', values: { mode: 'chat', color: '#1a7f4b', position: 'left', label: 'Ask us', greeting: 'Hello! Ask us anything about your project.' } },
  { key: 'quote', name: 'Quote request form', about: 'A short contact form that asks how to reply, by email or text.', values: { mode: 'email_sms', color: '#b54708', position: 'right', label: 'Get a quote', greeting: 'Tell us what you need and we will get back to you.' } },
  { key: 'allinone', name: 'All in one', about: 'Chat, a contact form, booking and a call button in one panel.', values: { mode: 'all_in_one', color: '#5b3cc4', position: 'right', label: 'Talk to us', greeting: 'Pick the way that suits you.' } },
  { key: 'dark', name: 'Dark and quiet', about: 'A dark bubble that stays out of the way.', values: { mode: 'chat', color: '#24292f', position: 'right', label: '', greeting: 'Questions? We are here.' } },
];
export function presetValues(key) {
  const p = PRESETS.find((x) => x.key === key);
  if (!p) return { error: 'Choose one of the ready-made looks' };
  const v = p.values;
  const checks = [cleanColor(v.color), cleanGreeting(v.greeting), cleanMode(v.mode), cleanPosition(v.position), cleanLabel(v.label)];
  const bad = checks.find((c) => c.error);
  return bad ? { error: bad.error } : { value: { name: p.name, ...v } };
}

// Why a visitor message is held for review instead of delivered. '' = deliver it.
export function flagReason(body, { honeypot = false } = {}) {
  if (honeypot) return 'honeypot';
  const urls = (String(body || '').match(/https?:\/\/|www\./gi) || []).length;
  if (urls >= 3) return 'links';
  return '';
}
export const FLAG_LABELS = { honeypot: 'Hidden field filled in', links: 'Several links', surge: 'Too many chats at once' };
export const MAX_FLAGGED_PER_WIDGET = 200;

// A GA4 event name for each widget moment (names are ours; they follow GA4's lower_snake_case rule).
export const GA4_EVENTS = { open: 'rankhub_chat_opened', start: 'rankhub_chat_started', form: 'rankhub_chat_form_sent' };
export const EVENT_KINDS = ['load', 'open'];
