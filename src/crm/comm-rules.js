// Pure rules for the communication batch (JobNimbus parity jn107): the outbound-email gate, quiet hours and the daily
// cap in a contact's time zone, SPF/DMARC evaluation and @mention parsing. No database, no network: everything here
// is unit-tested in test/crm.jn107.pure.test.js, and the modules that do I/O (email-out, email-in, notifications)
// call these.

import { NEW_NOTIFICATION_KINDS } from '../field/settings-core.js'; // lane I: fifteen more kinds for the notification matrix

export const GATE_OFF = 'Outbound email is off (Settings)';
export const NO_SMTP = 'Outbound email is on but SMTP is not configured (SMTP_HOST, SMTP_USER, SMTP_PASS).';
// Contact-note types are labels only. Keep every saved legacy key, with each key fitting crm_notes.note_type.
export const NOTE_TYPE_LABELS = Object.freeze({
  general: 'General',
  call: 'Call',
  meeting: 'Meeting',
  site_visit: 'Site visit',
  email: 'Email',
  text_message: 'Text message',
  automation: 'Automation',
});
export const NOTE_TYPES = Object.freeze(Object.keys(NOTE_TYPE_LABELS));
export const NOTIFICATION_KINDS = ['mention', 'message_received', 'task_assigned', 'task_due', 'job_status', 'report_alert', 'workflow_notification', 'lead_new', 'job_assigned', 'bid_won', 'photo_recap', 'rank_score', 'proposal_viewed', ...Object.keys(NEW_NOTIFICATION_KINDS)];
export const KIND_LABELS = { mention: 'Mentions', message_received: 'Message received', task_assigned: 'Task assigned', task_due: 'Task due', job_status: 'Job status', report_alert: 'Report alerts', workflow_notification: 'Workflow notifications', lead_new: 'New lead', job_assigned: 'Job assigned to my crew', bid_won: 'Bid won', photo_recap: 'Photo recap ready', rank_score: 'Weekly Local Rank Score', proposal_viewed: 'Proposal opened' , ...NEW_NOTIFICATION_KINDS };
// iOS app (262): the five kinds added for the iPhone app are OFF until a person turns them on (in the app, on the phone,
// by email: all three), because notifications are off by Marcos's standing decision. The seven older kinds keep their
// shipped defaults (in the app on, email off, phone on).
export const OFF_BY_DEFAULT_KINDS = ['lead_new', 'job_assigned', 'bid_won', 'photo_recap', 'rank_score', ...Object.keys(NEW_NOTIFICATION_KINDS)]; // lane I kinds start off, like notifications generally
export const offByDefault = (kind) => OFF_BY_DEFAULT_KINDS.includes(kind);
export const DEFAULTS = { outbound_email: 0, sender_name: '', sender_email: '', reply_to: '', email_daily_cap: 200, quiet_start: '21:00', quiet_end: '08:00', quiet_tz: 'America/New_York', track_opens: 0 };

// Customer email goes out only when the workspace switched it on AND an SMTP mailbox is configured.
export function emailGate(settings, smtpConfigured) {
  if (!Number(settings?.outbound_email)) return { on: false, adapter: smtpConfigured ? 'smtp' : null, reason: GATE_OFF };
  if (!smtpConfigured) return { on: false, adapter: null, reason: NO_SMTP };
  return { on: true, adapter: 'smtp', reason: '' };
}

// ---------- time ----------
export function validZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 40) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
export function minutesOf(hhmm) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
// Wall-clock parts of `date` in `tz`.
export function localParts(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(date).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  return { y: p.year, mo: p.month, d: p.day, h: p.hour % 24, mi: p.minute, s: p.second };
}
function offsetMs(date, tz) {
  const p = localParts(date, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(date.getTime() / 1000) * 1000;
}
// The instant when the wall clock in `tz` reads `minute` minutes past midnight, `dayOffset` days after `date`'s local day.
export function zonedAt(date, tz, dayOffset, minute) {
  const p = localParts(date, tz);
  const wall = Date.UTC(p.y, p.mo - 1, p.d + dayOffset, 0, minute);
  let t = wall - offsetMs(new Date(wall), tz);
  t = wall - offsetMs(new Date(t), tz); // second pass lands on the right side of a DST change
  return new Date(t);
}
export function inQuietWindow(minute, start, end) {
  if (start == null || end == null || start === end) return false;
  return start > end ? (minute >= start || minute < end) : (minute >= start && minute < end);
}
// null when `now` is outside quiet hours for the contact; otherwise the instant quiet hours end.
export function quietUntil(now, { quiet_start = DEFAULTS.quiet_start, quiet_end = DEFAULTS.quiet_end, tz = DEFAULTS.quiet_tz } = {}) {
  const zone = validZone(tz) ? tz : DEFAULTS.quiet_tz;
  const start = minutesOf(quiet_start); const end = minutesOf(quiet_end);
  const p = localParts(now, zone); const minute = p.h * 60 + p.mi;
  if (!inQuietWindow(minute, start, end)) return null;
  return zonedAt(now, zone, minute >= end ? 1 : 0, end);
}
// Start of the local day (for counting today's sends) and the next morning (where cap overflow waits).
export function localDayStart(now, tz = DEFAULTS.quiet_tz) { return zonedAt(now, validZone(tz) ? tz : DEFAULTS.quiet_tz, 0, 0); }
export function nextMorning(now, settings = {}) {
  const zone = validZone(settings.quiet_tz) ? settings.quiet_tz : DEFAULTS.quiet_tz;
  return zonedAt(now, zone, 1, minutesOf(settings.quiet_end) ?? 480);
}
// Daily cap: how many may still go out today. A cap below 1 is treated as the default.
export function capCheck(sentToday, cap) {
  const limit = Number.isInteger(Number(cap)) && Number(cap) > 0 ? Number(cap) : DEFAULTS.email_daily_cap;
  const remaining = Math.max(0, limit - Math.max(0, Number(sentToday) || 0));
  return { limit, remaining, allowed: remaining > 0 };
}

// ---------- deliverability ----------
export function domainOf(email) {
  const m = /@([a-z0-9.-]+\.[a-z]{2,})$/i.exec(String(email || '').trim());
  return m ? m[1].toLowerCase() : '';
}
// txt: { root: [[chunks]], dmarc: [[chunks]] } as node:dns resolveTxt returns them (each record split in chunks).
export function evaluateDns(domain, txt = {}) {
  const join = (rows) => (rows || []).map((r) => (Array.isArray(r) ? r.join('') : String(r)));
  const spf = join(txt.root).find((r) => /^v=spf1(\s|$)/i.test(r.trim())) || '';
  const dmarc = join(txt.dmarc).find((r) => /^v=DMARC1\s*(;|$)/i.test(r.trim())) || '';
  const policy = (/;\s*p=(none|quarantine|reject)/i.exec(dmarc) || [])[1] || '';
  return { domain, spf: spf ? 'pass' : 'missing', spf_record: spf.slice(0, 300), dmarc: dmarc ? 'pass' : 'missing', dmarc_record: dmarc.slice(0, 300), dmarc_policy: policy.toLowerCase() };
}

// ---------- @mentions ----------
// Tokens: @someone@example.com, @first.last / @first_last / @first, and @"First Last". Lower-cased, unique.
export function parseMentions(text) {
  const s = String(text || '');
  const out = new Set();
  for (const m of s.matchAll(/(^|[^\w@])@"([^"\n]{1,80})"/g)) out.add(m[2].trim().toLowerCase());
  for (const m of s.matchAll(/(^|[^\w@])@([a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)) out.add(m[2].toLowerCase());
  for (const m of s.matchAll(/(^|[^\w@"])@([a-z][a-z0-9._-]{0,60})(?![\w@.-])/gi)) out.add(m[2].replace(/[._-]+$/, '').toLowerCase());
  return [...out].filter(Boolean);
}
// users: [{ id, name, email }]. A first-name token matches only when exactly one user has that first name.
export function matchMentions(tokens, users) {
  const norm = (v) => String(v || '').toLowerCase().replace(/[\s._-]+/g, '');
  const ids = new Set();
  for (const t of tokens) {
    const key = norm(t);
    if (!key) continue;
    let hit = users.filter((u) => String(u.email || '').toLowerCase() === t);
    if (!hit.length) hit = users.filter((u) => norm(u.name) === key || norm(String(u.email || '').split('@')[0]) === key);
    if (!hit.length) {
      const first = users.filter((u) => norm(String(u.name || '').split(/\s+/)[0]) === key);
      if (first.length === 1) hit = first;
    }
    if (hit.length === 1) ids.add(hit[0].id);
  }
  return [...ids];
}
