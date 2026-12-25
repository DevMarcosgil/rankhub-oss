// GHL parity lane 12 (2026-10-19), Countdown timers: the pure rules. A timer is one of three kinds:
//   fixed      counts down to one date and time (ends_at, UTC in the database)
//   duration   counts down a set time from the moment THIS recipient first sees it (evergreen offers: "24 hours from now")
//   recurring  counts down to the next daily or weekly moment in a time zone (every day at 17:00, or every Friday at 17:00)
// remainingFor() answers "how long is left right now" for one viewer; the image and the embed script both call it,
// so an email and a page that use the same timer always agree.
import { zonedAt, localParts, validZone, minutesOf, DEFAULTS } from './comm-rules.js';
import { hexRgb, drawable, GLYPH_CHARS } from './countdown-gif.js';

export const fail = (status, message) => { const e = new Error(message); e.crm = true; e.statusCode = status; throw e; };
export const KINDS = ['fixed', 'duration', 'recurring'];
export const KIND_LABELS = { fixed: 'Fixed date', duration: 'Time from first view', recurring: 'Repeats' };

export function remainingFor(t, now = new Date(), firstSeen = null) {
  const at = now.getTime();
  if (t.kind === 'fixed') return t.ends_at ? new Date(t.ends_at).getTime() - at : 0;
  if (t.kind === 'duration') {
    const start = firstSeen ? new Date(firstSeen).getTime() : at;
    return start + Number(t.duration_min || 0) * 60000 - at;
  }
  if (t.kind === 'recurring') {
    const tz = validZone(t.tz) ? t.tz : DEFAULTS.quiet_tz;
    const minute = minutesOf(t.recur_time);
    if (minute == null) return 0;
    if (t.recur_unit === 'week') {
      const dow = Number(t.recur_dow);
      const p = localParts(now, tz);
      const today = new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay();
      for (let off = 0; off <= 7; off++) {
        if ((today + off) % 7 !== dow) continue;
        const target = zonedAt(now, tz, off, minute);
        if (target.getTime() > at) return target.getTime() - at;
      }
      return 0;
    }
    const today = zonedAt(now, tz, 0, minute);
    return (today.getTime() > at ? today : zonedAt(now, tz, 1, minute)).getTime() - at;
  }
  return 0;
}

const hex = (v, dflt, label) => { if (v == null || v === '') return dflt; const s = String(v).trim(); if (!hexRgb(s)) fail(400, `${label} must be a colour like #1f2937`); return s.startsWith('#') ? s.toLowerCase() : `#${s.toLowerCase()}`; };
const flag = (v, dflt) => (v === undefined ? dflt : ['1', 'true', 'on', true, 1].includes(v) ? 1 : 0);
// Form input to the stored columns. Throws a plain 400 message.
export function normalizeTimer(input, { str }) {
  const name = str(input.name, { max: 80, min: 1, label: 'Name' });
  const kind = KINDS.includes(input.kind) ? input.kind : fail(400, 'Choose fixed date, time from first view, or repeats');
  const out = { name, kind, ends_at: null, duration_min: null, recur_unit: '', recur_time: '', recur_dow: null, tz: DEFAULTS.quiet_tz };
  if (kind === 'fixed') {
    const raw = String(input.ends_at || '').trim();
    const d = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw) ? new Date(raw.length === 16 ? `${raw}:00` : raw) : null;
    // A datetime-local value has no zone; it is read in the timer's time zone.
    const tz = validZone(input.tz) ? input.tz : DEFAULTS.quiet_tz;
    out.tz = tz;
    if (!d || Number.isNaN(d.getTime())) fail(400, 'Enter the end date and time');
    const [datePart, timePart] = raw.slice(0, 16).split('T');
    // raw with an explicit zone (Z or +hh:mm) is used as given; anything else is a wall time in `tz`.
    const [y, mo, dd] = datePart.split('-').map(Number); const [hh, mi] = timePart.split(':').map(Number);
    if (new Date(Date.UTC(y, mo - 1, dd)).getUTCDate() !== dd || hh > 23 || mi > 59) fail(400, 'That date does not exist');
    if (/[zZ]|[+-]\d{2}:\d{2}$/.test(raw)) out.ends_at = d;
    else {
      // The wall time hh:mi on y-mo-dd in tz. Start from that wall time read as UTC, find which local day it lands on in tz,
      // and step the whole days between that day and the wanted one.
      const guess = new Date(Date.UTC(y, mo - 1, dd, hh, mi));
      const p = localParts(guess, tz);
      const days = Math.round((Date.UTC(y, mo - 1, dd) - Date.UTC(p.y, p.mo - 1, p.d)) / 86400000);
      out.ends_at = zonedAt(guess, tz, days, hh * 60 + mi);
    }
  } else if (kind === 'duration') {
    const mins = Number(input.duration_min);
    if (!Number.isInteger(mins) || mins < 1 || mins > 60 * 24 * 90) fail(400, 'Use 1 minute to 90 days (in minutes)');
    out.duration_min = mins;
  } else {
    const unit = input.recur_unit === 'week' ? 'week' : 'day';
    const t = String(input.recur_time || '');
    if (minutesOf(t) == null) fail(400, 'Time of day uses HH:MM (24-hour)');
    out.recur_unit = unit; out.recur_time = t;
    out.tz = validZone(input.tz) ? input.tz : DEFAULTS.quiet_tz;
    if (unit === 'week') {
      const dow = input.recur_dow === '' || input.recur_dow == null ? NaN : Number(input.recur_dow);
      if (!Number.isInteger(dow) || dow < 0 || dow > 6) fail(400, 'Choose the weekday (0 Sunday to 6 Saturday)');
      out.recur_dow = dow;
    }
  }
  out.width = Math.max(200, Math.min(600, Math.round(Number(input.width) || 480)));
  out.bg_color = hex(input.bg_color, '#1f2937', 'Background colour');
  out.text_color = hex(input.text_color, '#ffffff', 'Number colour');
  out.label_color = hex(input.label_color, '#9ca3af', 'Label colour');
  out.show_days = flag(input.show_days, 1);
  const expired = String(input.expired_text ?? 'Offer ended').trim().slice(0, 24) || 'Offer ended';
  if (drawable(expired).trim() === '' ) fail(400, `Ended text can use letters, numbers and ${GLYPH_CHARS.replace(/[A-Z0-9 ]/g, '')}`);
  out.expired_text = expired;
  return out;
}

// The line of HTML a page pastes in. The script renders a live text countdown that reads the same remaining time from
// RankHub, so a page and an email that share a timer agree to the second.
export function embedSnippets(baseUrl, t) {
  const root = String(baseUrl || '').replace(/\/$/, '');
  return {
    image: `<img src="${root}/cd/${t.token}.gif" alt="Countdown" width="${t.width}" style="max-width:100%;height:auto">`,
    script: `<span data-rh-countdown="${t.token}"></span><script src="${root}/cd/${t.token}.js" async></script>`,
  };
}
