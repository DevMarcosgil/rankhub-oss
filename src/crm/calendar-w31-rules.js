// W3.1 calendars and booking: the pure rules. No database, no network, no server. Everything a booking page may show, accept or
// embed is decided here, so a test can prove it without a browser. Throws RuleError (statusCode + crm) like service-rules.js.
import crypto from 'node:crypto';
import { RuleError } from './service-rules.js';
import { zonedParts } from './calendar-rules.js';

const bad = (m) => { throw new RuleError(400, m); };
export const flag = (v) => (['1', 'true', 'on', 'yes', true, 1].includes(v) ? 1 : 0);

// ---------- the booking address a person can read (D-A2-090) ----------
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/;
// Words that would collide with a route under /book/<key>/.
export const RESERVED_SLUGS = new Set(['embed', 'embed-js', 'api', 'manage', 'new', 'admin', 'static', 'multi', 'calendars', 'widget']);
// '' -> null (no custom address). Returns the clean slug or throws.
export function cleanSlug(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (!SLUG_RE.test(s) || s.includes('--')) bad('Use 3 to 60 letters, digits or single dashes for the booking address, starting and ending with a letter or digit');
  if (RESERVED_SLUGS.has(s)) bad('That booking address is reserved. Choose another.');
  return s;
}
export const KEY_RE = /^[a-f0-9]{16}$/;
export const newPublicKey = () => crypto.randomBytes(8).toString('hex');

// ---------- the description: a few safe marks, everything else is plain text (GHL-064) ----------
// **bold**, _italic_, [text](https://link), "- " bullet lines, blank line = new paragraph. The text is escaped first, so a
// pasted tag stays text. Only http(s) links are made, always with rel noopener.
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
function inline(escaped) {
  return escaped
    .replace(/\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)<>"']{1,300})\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer nofollow">${t}</a>`)
    .replace(/\*\*([^*\n]{1,200})\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])_([^_\n]{1,200})_(?=$|[^\w])/g, '$1<em>$2</em>');
}
export function richText(src) {
  const text = String(src ?? '').replace(/\r\n?/g, '\n').slice(0, 2000).trim();
  if (!text) return '';
  return text.split(/\n{2,}/).map((block) => {
    const lines = block.split('\n').map((l) => l.trimEnd());
    if (lines.every((l) => /^[-*] /.test(l))) return `<ul>${lines.map((l) => `<li>${inline(esc(l.slice(2)))}</li>`).join('')}</ul>`;
    return `<p>${lines.map((l) => inline(esc(l))).join('<br>')}</p>`;
  }).join('');
}

// ---------- look of the page (GHL-064, D-A2-092, D-A2-034) ----------
export const LAYOUTS = ['standard', 'compact'];
export const ORDERS = ['date_first', 'form_first'];
export function cleanColor(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return '';
  if (!/^#[0-9a-f]{6}$/.test(s)) bad('Use a colour like #1a73e8 (six hex digits), or leave it empty');
  return s;
}
export function cleanButtonText(v) {
  const s = String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (s.length > 40) bad('The button text is at most 40 characters');
  return s;
}
// The colour goes into one custom property on the page, built only from a validated #rrggbb, so it cannot carry markup.
export const colorStyle = (c) => (/^#[0-9a-f]{6}$/.test(c || '') ? `--bk-accent:${c}` : '');

// ---------- "look busy" (D-A2-023) ----------
const fnv = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; };
// Hides pct percent of the open times, the same ones every time the page loads (a refresh must not change the picture).
// Never hides every time of a day: the least hideable one stays.
export function lookBusy(items, pct, seed = '') {
  const p = Math.max(0, Math.min(90, Math.trunc(Number(pct) || 0)));
  if (!p || !Array.isArray(items) || items.length < 2) return items;
  const scored = items.map((it) => ({ it, h: fnv(`${seed}|${it.start_at}`) % 100 }));
  const keep = scored.filter((s) => s.h >= p);
  if (keep.length) return keep.map((s) => s.it);
  const best = scored.reduce((a, b) => (b.h > a.h ? b : a));
  return [best.it];
}
export function cleanLookBusy(v) {
  const n = Number(v === '' || v == null ? 0 : v);
  if (!Number.isInteger(n) || n < 0 || n > 90) bad('Look busy is a whole number from 0 to 90 (percent of times hidden)');
  return n;
}

// ---------- booking window that counts only days with opening hours (D-A2-024) ----------
const weekdayOf = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
const addDay = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
// The last date a visitor may book: today plus `days`, counting only dates that have opening hours when countOpenDays is on.
export function lastBookableDate({ availability, tz, nowMs, days, countOpenDays }) {
  const today = zonedParts(nowMs, tz).date;
  if (!(days > 0)) return null;
  if (!countOpenDays) return addDay(today, days);
  const open = new Set((Array.isArray(availability) ? availability : []).map((w) => Number(w.day)));
  if (!open.size) return today;
  let counted = 0; let d = today;
  for (let i = 0; i < 6000; i++) {
    d = addDay(d, 1);
    if (open.has(weekdayOf(d))) { counted += 1; if (counted >= days) return d; }
  }
  return d;
}

// ---------- several lengths on one calendar (D-A2-084) ----------
export function parseDurations(v) {
  const list = Array.isArray(v) ? v : String(v ?? '').split(/[\s,;]+/).filter(Boolean);
  const out = [...new Set(list.map(Number))];
  if (out.length > 8) bad('Offer up to 8 meeting lengths');
  for (const n of out) if (!Number.isInteger(n) || n < 5 || n > 480 || n % 5) bad('Meeting lengths are whole minutes from 5 to 480, in 5-minute steps');
  return out.sort((a, b) => a - b);
}
export const durationsText = (list) => (list || []).join(', ');
// The lengths a booker may pick: the listed ones plus the calendar's own. One option = no picker.
export function allowedDurations(cal) {
  let list = [];
  try { list = parseDurations(cal?.durations ?? ''); } catch { list = []; }
  if (!list.length) return [];
  return [...new Set([...list, Number(cal.duration_minutes)])].sort((a, b) => a - b);
}

// ---------- several places to meet (D-A2-085) ----------
export const LOCATION_TYPES = ['phone', 'in_person', 'zoom', 'custom'];
const LOCATION_LABEL = { phone: 'Phone call', in_person: 'In person', zoom: 'Video call (Zoom)', custom: 'Video call' };
// One per line: "phone", "phone: We call the number you give", "in_person: 12 Main St", "zoom", "custom: https://meet.example.com/room".
export function parseLocations(input) {
  let rows;
  if (Array.isArray(input)) rows = input.map((r) => ({ type: r?.type, value: r?.value }));
  else {
    rows = String(input ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
      const i = l.indexOf(':');
      return i < 0 ? { type: l.toLowerCase().replace(/[\s-]+/g, '_'), value: '' } : { type: l.slice(0, i).trim().toLowerCase().replace(/[\s-]+/g, '_'), value: l.slice(i + 1).trim() };
    });
  }
  if (rows.length > 6) bad('Offer up to 6 places to meet');
  return rows.map((r, i) => {
    const type = String(r.type || '');
    if (!LOCATION_TYPES.includes(type)) bad('A place to meet is phone, in_person, zoom or custom');
    let value = String(r.value ?? '').trim();
    if (type === 'in_person') { if (!value) bad('In person needs an address'); if (value.length > 200) bad('The address is at most 200 characters'); }
    if (type === 'phone' && value.length > 60) bad('The phone note is at most 60 characters');
    if (type === 'zoom') value = '';
    if (type === 'custom') {
      let u; try { u = new URL(value); } catch { bad('A video link must be a full https address'); }
      if (u.protocol !== 'https:' || value.length > 500) bad('A video link must be a https address of at most 500 characters');
      value = u.toString();
    }
    return { id: `l${i + 1}`, type, label: LOCATION_LABEL[type], value };
  });
}
export const locationsText = (list) => (list || []).map((l) => (l.value ? `${l.type}: ${l.value}` : l.type)).join('\n');
export const parseLocationsJson = (v) => { try { const a = typeof v === 'string' ? JSON.parse(v || '[]') : (v || []); return Array.isArray(a) ? a : []; } catch { return []; } };

// ---------- the sites that may frame the page (D-A2-033) ----------
const ORIGIN_RE = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?::\d{1,5})?$/;
export function parseOrigins(v) {
  const list = Array.isArray(v) ? v : String(v ?? '').split(/[\s,;]+/).filter(Boolean);
  const out = [...new Set(list.map((s) => String(s).trim().toLowerCase().replace(/\/+$/, '')))];
  if (out.length > 10) bad('List up to 10 websites');
  for (const o of out) if (!ORIGIN_RE.test(o) || o.length > 100) bad('A website is a https address with no path, like https://www.example.com');
  return out;
}
export const originsText = (list) => (list || []).join('\n');
// The framing rule for the booking page. Never a bare *: a page nobody listed may be framed only by itself.
export const frameAncestors = (origins, embedRequested) => `frame-ancestors 'self'${embedRequested && origins?.length ? ` ${origins.join(' ')}` : ''}`;
export const BOOKING_CSP = (origins, embedRequested) => `default-src 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; ${frameAncestors(origins, embedRequested)}`;
// Batch R2 D-A2-048: a calendar whose owner put their own tracking/custom code on the booking page (CRM_BOOKING_PAGE_CODE) gets a
// page policy that lets that code run — the owner's explicit opt-in for their own page, the same trade-off every booking-page
// editor makes. Used only for that calendar's own booking page, never anywhere else.
export const BOOKING_CSP_WITH_CODE = (origins, embedRequested) => `default-src 'none'; style-src 'self' 'unsafe-inline' https:; font-src 'self' https: data:; img-src 'self' data: https:; script-src 'self' 'unsafe-inline' https:; connect-src 'self' https:; form-action 'self'; base-uri 'none'; ${frameAncestors(origins, embedRequested)}`;
export const EMBED_SANDBOX = 'allow-forms allow-scripts allow-same-origin allow-popups';
const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const CAL_TOKEN_RE = /^[a-f0-9]{32}$/;
export function embedSnippets(origin, { token, key = '', slugs = [] }) {
  if (!CAL_TOKEN_RE.test(String(token))) bad('A valid calendar is required');
  const o = attr(origin);
  const out = {
    iframe: `<iframe src="${o}/b/${token}?embed=1" title="Book an appointment" width="100%" height="780" style="border:0;max-width:720px" sandbox="${EMBED_SANDBOX}" loading="lazy"></iframe>`,
    script: `<script src="${o}/b/${token}/embed.js" async></script>`,
  };
  const clean = (slugs || []).filter((s) => SLUG_RE.test(s)).slice(0, 10);
  if (KEY_RE.test(key) && clean.length > 1) out.multi = `<iframe src="${o}/book/${key}?c=${clean.join(',')}&amp;embed=1" title="Book an appointment" width="100%" height="780" style="border:0;max-width:720px" sandbox="${EMBED_SANDBOX}" loading="lazy"></iframe>`;
  return out;
}
// The loader: the token is baked in and checked, so the script address cannot be bent to frame anything else.
export function loaderJs(token) {
  if (!CAL_TOKEN_RE.test(String(token))) bad('A valid calendar is required');
  return `(function(){try{var s=document.currentScript;if(!s)return;var o=new URL(s.src).origin;var f=document.createElement("iframe");`
    + `f.src=o+"/b/${token}?embed=1";f.title="Book an appointment";f.setAttribute("sandbox",${JSON.stringify(EMBED_SANDBOX)});f.setAttribute("loading","lazy");`
    + `f.style.cssText="border:0;width:100%;max-width:720px;height:780px";`
    + `window.addEventListener("message",function(e){if(e.origin!==o||e.source!==f.contentWindow)return;var h=e.data&&e.data.rhBookingHeight;`
    + `if(typeof h==="number"&&h>200&&h<6000)f.style.height=Math.ceil(h)+"px"});`
    + `if(s.parentNode)s.parentNode.insertBefore(f,s.nextSibling)}catch(e){if(window.console)console.warn("RankHub booking",e)}})();`;
}

// ---------- consent (D-A2-086) ----------
export function cleanConsent(v) {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (s.length > 500) bad('The consent line is at most 500 characters');
  return s;
}
export const consentGiven = (v) => flag(Array.isArray(v) ? v[v.length - 1] : v) === 1;

// ---------- cancel and reschedule cut-off (GHL-067) ----------
export function cleanCutoff(v) {
  const n = Number(v === '' || v == null ? 0 : v);
  if (!Number.isInteger(n) || n < 0 || n > 720) bad('The cut-off is a whole number of hours from 0 to 720');
  return n;
}
export function cutoffProblem(cutoffHours, startMs, now = Date.now()) {
  const h = Number(cutoffHours) || 0;
  if (h > 0 && Number(startMs) - now < h * 3600000) return `Changes close ${h} hour${h === 1 ? '' : 's'} before the appointment. Please contact the business to change this booking.`;
  return null;
}

// ---------- messages per calendar (GHL-066, D-A2-041) ----------
export const NOTICE_KINDS = ['confirmation', 'reschedule', 'cancel', 'reminder'];
export const NOTICE_CHANNELS = ['email', 'sms', 'whatsapp', 'inapp'];
export const NOTICE_KIND_LABEL = { confirmation: 'Booking confirmation', reschedule: 'Rescheduled', cancel: 'Cancelled', reminder: 'Reminder' };
export const NOTICE_CHANNEL_LABEL = { email: 'Email', sms: 'Text message', whatsapp: 'WhatsApp', inapp: 'Alert for my team' };
export const NOTICE_VARS = ['name', 'first_name', 'calendar', 'when', 'manage_link', 'meeting', 'business'];
const DEFAULTS = {
  confirmation: { subject: 'You are booked: {{calendar}}', body: 'Hi {{first_name}}, you are booked for {{calendar}} on {{when}}.{{meeting}}\nNeed to change it? {{manage_link}}' },
  reschedule: { subject: 'Your booking moved: {{calendar}}', body: 'Hi {{first_name}}, your {{calendar}} booking is now {{when}}.{{meeting}}\nManage it here: {{manage_link}}' },
  cancel: { subject: 'Cancelled: {{calendar}}', body: 'Hi {{first_name}}, your {{calendar}} booking for {{when}} was cancelled.' },
  reminder: { subject: 'Reminder: {{calendar}} on {{when}}', body: 'Hi {{first_name}}, a reminder of your {{calendar}} booking on {{when}}.{{meeting}}\nNeed to change it? {{manage_link}}' },
};
const ALERT_DEFAULTS = {
  confirmation: { subject: 'New booking: {{calendar}}', body: '{{name}} booked {{calendar}} for {{when}}.' },
  reschedule: { subject: 'Booking moved: {{calendar}}', body: '{{name}} moved {{calendar}} to {{when}}.' },
  cancel: { subject: 'Booking cancelled: {{calendar}}', body: '{{name}} cancelled {{calendar}} ({{when}}).' },
  reminder: { subject: 'Coming up: {{calendar}}', body: '{{name}}: {{calendar}} on {{when}}.' },
};
export function defaultNotice(kind, channel) {
  if (!NOTICE_KINDS.includes(kind) || !NOTICE_CHANNELS.includes(channel)) bad('Unknown message');
  const d = (channel === 'inapp' ? ALERT_DEFAULTS : DEFAULTS)[kind];
  return { kind, channel, subject: channel === 'email' || channel === 'inapp' ? d.subject : '', body: d.body, offset_minutes: kind === 'reminder' ? 1440 : 0 };
}
export function cleanNotice(input, existing = null) {
  const kind = String(input.kind ?? existing?.kind ?? '');
  const channel = String(input.channel ?? existing?.channel ?? '');
  if (!NOTICE_KINDS.includes(kind)) bad('Choose confirmation, reschedule, cancel or reminder');
  if (!NOTICE_CHANNELS.includes(channel)) bad('Choose email, text, WhatsApp or an alert for your team');
  const def = defaultNotice(kind, channel);
  const subject = input.subject !== undefined ? String(input.subject).replace(/[\r\n]+/g, ' ').trim() : (existing?.subject ?? def.subject);
  const body = input.body !== undefined ? String(input.body).replace(/\r\n?/g, '\n').trim() : (existing?.body ?? def.body);
  if (!body) bad('Write the message');
  if (body.length > 1500) bad('A message is at most 1500 characters');
  if (subject.length > 200) bad('A subject is at most 200 characters');
  if ((channel === 'email' || channel === 'inapp') && !subject) bad('Add a subject');
  let offset = 0;
  if (kind === 'reminder') {
    offset = Number(input.offset_minutes ?? existing?.offset_minutes ?? def.offset_minutes);
    if (!Number.isInteger(offset) || offset < 5 || offset > 43200) bad('A reminder goes out 5 minutes to 30 days before the appointment');
  }
  const wa = channel === 'whatsapp' ? String(input.wa_template ?? existing?.wa_template ?? '').trim() : '';
  if (wa && !/^[a-z0-9_]{1,80}(:[A-Za-z_]{2,10})?$/.test(wa)) bad('A WhatsApp template is its name, optionally name:language');
  return { kind, channel, enabled: input.enabled !== undefined ? flag(input.enabled) : (existing ? Number(existing.enabled) : 0), offset_minutes: offset, subject: channel === 'sms' || channel === 'whatsapp' ? '' : subject, body, wa_template: wa };
}
// {{name}} style fields only; anything not in NOTICE_VARS is removed, never evaluated.
export function renderNotice(text, vars) {
  return String(text || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k) => (NOTICE_VARS.includes(k) ? String(vars[k] ?? '') : ''));
}

// The manage link's secret part: same formula the booking receipt carries (calendar.js uses this too).
export const manageToken = (secret, appointmentId, requestKey) => crypto.createHmac('sha256', secret).update(`${appointmentId}:${requestKey}`).digest('hex');

// ---------- global settings (F-219) ----------
export function cleanSettings(input, existing = {}) {
  const has = (k) => input[k] !== undefined;
  const primary = has('primary_calendar_id') ? (input.primary_calendar_id === '' || input.primary_calendar_id === null ? null : Number(input.primary_calendar_id)) : (existing.primary_calendar_id ?? null);
  if (primary !== null && !(Number.isSafeInteger(primary) && primary > 0)) bad('Choose one of your calendars');
  return {
    primary_calendar_id: primary,
    allow_contact_creation: has('allow_contact_creation') ? flag(input.allow_contact_creation) : (existing.allow_contact_creation ?? 1),
    raise_triggers: has('raise_triggers') ? flag(input.raise_triggers) : (existing.raise_triggers ?? 1),
    check_conflicts: has('check_conflicts') ? flag(input.check_conflicts) : (existing.check_conflicts ?? 0),
  };
}
export const DEFAULT_SETTINGS = { primary_calendar_id: null, allow_contact_creation: 1, raise_triggers: 1, check_conflicts: 0 };

// ---------- why a time cannot be booked (D-A2-035) ----------
// facts: plain values the database layer gathered. Returns [{ level: 'problem'|'warning'|'ok', text }].
export function explain(f) {
  const out = []; const add = (level, text) => out.push({ level, text });
  if (f.deleted) add('problem', 'This calendar is deleted. Restore it to take bookings.');
  if (!f.active) add('problem', 'This calendar is paused. Switch its status to "Taking bookings".');
  if (!f.windows) add('problem', 'No opening hours are set, so no time can be booked.');
  else if (f.date && !f.dayOpen) add('warning', `The calendar has no opening hours on ${f.weekdayName} (${f.date}).`);
  if (f.team && !f.members) add('warning', 'A team calendar with no members books like a personal one. Add members to share the work.');
  if (f.members) for (const m of f.memberRows || []) {
    if (!m.active) add('problem', `${m.email} is deactivated, so they are never offered.`);
    else if (m.ownHours && f.date && !m.dayOpen) add('warning', `${m.email} has their own hours and none on ${f.date}.`);
    if (m.externalError) add('warning', `${m.email}: the connected calendar reports "${m.externalError}", so its busy times are not applied.`);
  }
  if (f.ownerConnection) add(f.ownerConnection.ok ? 'ok' : 'warning', f.ownerConnection.ok ? `The owner's connected calendar (${f.ownerConnection.provider}) is read for busy times.` : `The owner's connected calendar needs attention: ${f.ownerConnection.error || 'not connected'}.`);
  if (f.leadMinutes > 0) add('ok', `Visitors need ${f.leadMinutes} minutes of notice.`);
  if (f.rangeProblem) add('warning', f.rangeProblem);
  if (f.windowEnds) add('ok', `Bookable through ${f.windowEnds}${f.countOpenDays ? ' (counting only days with opening hours)' : ''}.`);
  if (f.crossCheck) add('ok', 'Appointments on your other calendars also block this one for its owner.');
  if (f.blocks) add('warning', `${f.blocks} blocked time${f.blocks === 1 ? '' : 's'} on this calendar${f.date ? '' : ' in the coming year'}.`);
  if (f.date) {
    if (f.slots === 0) add('problem', `No open times on ${f.date}.`);
    else if (f.slots > 0) add('ok', `${f.slots} open time${f.slots === 1 ? '' : 's'} on ${f.date}.`);
    if (f.dayFull) add('problem', `The daily limit of ${f.maxPerDay} is reached on ${f.date}.`);
    if (f.reason) add('problem', f.reason);
  }
  if (!out.some((o) => o.level === 'problem')) add('ok', 'Nothing blocks this calendar from taking bookings.');
  return out;
}

// ---------- the time zone a visitor sees (D-A2-034) ----------
export function validZone(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(); return typeof tz === 'string' && tz.length <= 64 && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$|^UTC$/.test(tz); } catch { return false; } }
export const COMMON_ZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu', 'America/Toronto', 'America/Mexico_City', 'Europe/London', 'Europe/Berlin', 'Asia/Dubai', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Tokyo', 'Australia/Sydney', 'UTC'];
export const labelIn = (iso, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(iso));
