// Apple iCloud calendar over CalDAV (GHL parity wave 2, lane 18; GHL-062). The person makes an app-specific password at
// appleid.apple.com and enters their Apple ID with it; we keep both sealed (src/vault.js) and never show them again.
// The client reads when they are busy (a time-range report) and writes our bookings as events. No Apple account exists
// to verify this against today, so it is built against the CalDAV standard (RFC 4791) and tested with canned replies;
// it stays unverified live until someone connects a real account. `http` is injectable so tests never touch the network.
//   Errors are ICloudError with a kind: revoked (wrong or removed password), notfound, rate, other.
import { wallToInstant } from '../crm/calendar-rules.js';

const BASE = 'https://caldav.icloud.com';
export class ICloudError extends Error {
  constructor(message, { kind = 'other', status = 0 } = {}) { super(message); this.name = 'ICloudError'; this.kind = kind; this.status = status; }
}
const classify = (status) => (status === 401 || status === 403 ? 'revoked' : status === 404 ? 'notfound' : status === 429 ? 'rate' : 'other');

// ---------- ICS (pure) ----------
const unfold = (t) => String(t).replace(/\r?\n[ \t]/g, '');
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
export function buildIcs({ uid, title, startMs, endMs, description = '' }) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//RankHub//Calendar//EN', 'CALSCALE:GREGORIAN', 'BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${stamp(Date.now())}`, `DTSTART:${stamp(startMs)}`, `DTEND:${stamp(endMs)}`,
    `SUMMARY:${esc(title)}`, ...(description ? [`DESCRIPTION:${esc(description)}`] : []), 'END:VEVENT', 'END:VCALENDAR'].join('\r\n') + '\r\n';
}
// "20261019T130000Z" (UTC), "20261019T130000" with a TZID, or a floating time (read as UTC). All-day values return null.
function icsTime(value, params) {
  const v = String(value).trim();
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!m) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`; const minute = Number(m[4]) * 60 + Number(m[5]);
  const tzid = /TZID=([^;:]+)/i.exec(params || '')?.[1];
  if (m[7] || !tzid) return Date.parse(`${date}T${m[4]}:${m[5]}:${m[6]}Z`);
  try { return (wallToInstant(date, minute, tzid.replace(/^"|"$/g, ''))?.ms ?? null); } catch { return null; }
}
// -> [{ uid, start_ms, end_ms }] of events that block time: not cancelled, not marked free (TRANSP:TRANSPARENT), not all-day.
// A recurring event expanded by the server arrives as several VEVENTs with a RECURRENCE-ID; each gets its own uid.
export function parseIcsEvents(ics) {
  const text = unfold(ics); const out = [];
  for (const block of text.split('BEGIN:VEVENT').slice(1)) {
    const body = block.split('END:VEVENT')[0];
    const prop = (name) => { const m = new RegExp(`^${name}((?:;[^:\\r\\n]*)?):(.*)$`, 'im').exec(body); return m ? { params: m[1], value: m[2].trim() } : null; };
    const uid = prop('UID')?.value; const s = prop('DTSTART'); const e = prop('DTEND');
    if (!uid || !s) continue;
    if (/^CANCELLED$/i.test(prop('STATUS')?.value || '') || /^TRANSPARENT$/i.test(prop('TRANSP')?.value || '')) continue;
    const start = icsTime(s.value, s.params); if (start == null) continue;
    let end = e ? icsTime(e.value, e.params) : null;
    if (end == null) { const d = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/i.exec(prop('DURATION')?.value || ''); end = start + (d ? (Number(d[1] || 0) * 1440 + Number(d[2] || 0) * 60 + Number(d[3] || 0)) * 60000 : 3600000); }
    if (end <= start) continue;
    const rid = prop('RECURRENCE-ID')?.value;
    out.push({ uid: rid ? `${uid}#${rid}` : uid, start_ms: start, end_ms: end });
  }
  return out;
}
// Reads <tag>...</tag> bodies (namespace prefixes ignored) from a CalDAV multistatus reply.
const tagAll = (xml, tag) => [...String(xml).matchAll(new RegExp(`<(?:[A-Za-z0-9]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[A-Za-z0-9]+:)?${tag}>`, 'gi'))].map((m) => m[1]);
const xmlText = (s) => String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const hrefIn = (xml, wrapper) => { const w = tagAll(xml, wrapper)[0]; return w ? (tagAll(w, 'href')[0] || '').trim() : ''; };

export function makeClient({ credentials, http = fetch }) {
  const { apple_id: user, app_password: pass } = credentials;
  let calendarUrl = credentials.calendar_url || '';
  const auth = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  async function dav(method, url, { body, depth, headers = {} } = {}) {
    const res = await http(url, { method, headers: { Authorization: auth, ...(depth != null ? { Depth: String(depth) } : {}), ...(body ? { 'Content-Type': 'application/xml; charset=utf-8' } : {}), ...headers }, body });
    const text = await res.text().catch(() => '');
    if (!res.ok && res.status !== 207) throw new ICloudError(`iCloud ${res.status}`, { kind: classify(res.status), status: res.status });
    return text;
  }
  const abs = (href, from) => new URL(href, from).toString();
  return {
    provider: 'icloud',
    calendarUrl: () => calendarUrl,
    // Finds the person's calendar (the first event calendar, or the one called `name`). Wrong credentials surface as kind 'revoked'.
    async discover(name = '') {
      const principalXml = await dav('PROPFIND', `${BASE}/`, { depth: 0, body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>' });
      const principal = hrefIn(principalXml, 'current-user-principal');
      if (!principal) throw new ICloudError('iCloud did not return an account.', { kind: 'other' });
      const pUrl = abs(principal, BASE);
      const homeXml = await dav('PROPFIND', pUrl, { depth: 0, body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>' });
      const home = hrefIn(homeXml, 'calendar-home-set');
      if (!home) throw new ICloudError('iCloud did not return a calendar list.', { kind: 'other' });
      const hUrl = abs(home, pUrl);
      const listXml = await dav('PROPFIND', hUrl, { depth: 1, body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:displayname/><d:resourcetype/><c:supported-calendar-component-set/></d:prop></d:propfind>' });
      const cals = tagAll(listXml, 'response').map((r) => ({
        href: (tagAll(r, 'href')[0] || '').trim(), name: xmlText(tagAll(r, 'displayname')[0] || ''),
        isCal: /<(?:[A-Za-z0-9]+:)?calendar\b/i.test(tagAll(r, 'resourcetype')[0] || ''), events: /name="VEVENT"/i.test(r),
      })).filter((c) => c.isCal && c.events && c.href);
      const pick = (name && cals.find((c) => c.name.toLowerCase() === name.toLowerCase())) || cals[0];
      if (!pick) throw new ICloudError('No event calendar was found in this iCloud account.', { kind: 'notfound' });
      calendarUrl = abs(pick.href, hUrl).replace(/\/?$/, '/');
      return { calendar_url: calendarUrl, name: pick.name };
    },
    async busy(fromMs, toMs) {
      if (!calendarUrl) throw new ICloudError('Pick a calendar first.', { kind: 'notfound' });
      const range = `start="${stamp(fromMs)}" end="${stamp(toMs)}"`;
      const xml = await dav('REPORT', calendarUrl, { depth: 1, body: `<?xml version="1.0"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data><c:expand ${range}/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range ${range}/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>` });
      const seen = new Map();
      for (const data of tagAll(xml, 'calendar-data')) for (const ev of parseIcsEvents(xmlText(data))) if (ev.end_ms > fromMs && ev.start_ms < toMs) seen.set(ev.uid, ev);
      return [...seen.values()];
    },
    async createEvent({ title, startMs, endMs, description = '', uid = `rankhub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}` }) {
      if (!calendarUrl) throw new ICloudError('Pick a calendar first.', { kind: 'notfound' });
      await dav('PUT', `${calendarUrl}${encodeURIComponent(uid)}.ics`, { body: buildIcs({ uid, title, startMs, endMs, description }), headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'If-None-Match': '*' } });
      return uid;
    },
    async updateEvent(uid, { title, startMs, endMs, description = '' }) {
      await dav('PUT', `${calendarUrl}${encodeURIComponent(uid)}.ics`, { body: buildIcs({ uid, title, startMs, endMs, description }), headers: { 'Content-Type': 'text/calendar; charset=utf-8' } });
    },
    async deleteEvent(uid) {
      try { await dav('DELETE', `${calendarUrl}${encodeURIComponent(uid)}.ics`); } catch (e) { if (e.kind !== 'notfound') throw e; }
    },
  };
}
