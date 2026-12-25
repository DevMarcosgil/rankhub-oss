// src/crm/merge-tokens.js — W1.5 merge fields (pure: no database) (D-A1-124): the full list of tokens and a fallback for an empty one.
//   {{contact.first_name}}                       a contact field, a custom field, an address part, the source, the first / latest attribution
//   {{contact.first_name | default: "there"}}    the fallback text when the value is empty (single or double quotes; no braces inside)
//   {{custom.<key>}} {{company.<key>}}           project custom values and the contact's company
//   {{user.name}}                                the contact's owner, else the person acting (a workflow has none)
//   {{location.name}}                            the account: the project's business name, address, phone, email, website
//   {{right_now.year}}                           the date and time now, in the workspace time zone
//   {{appointment.start_time}} {{calendar.name}} the appointment the call passes in (the triggering one), else blank
// A value that comes from a record (a contact name, a custom field, a company name, a job address) is SEALED while the text is being built:
// it is swapped for a private marker, later passes (links, timers, job tokens) never see it, and the marker is replaced by the value once
// at the very end. So a contact called "{{link.abc}}" or "{{custom.secret}}" prints those characters; it is never evaluated as a token.
// Escaping for a page is the caller's last step (renderEmail escapes every merged text); nothing here writes markup.

const OPEN = ''; const CLOSE = '';
export function newVault() {
  const items = [];
  return {
    seal(v) { const s = String(v ?? '').replace(/[]/g, ''); if (!s) return ''; items.push(s); return `${OPEN}${items.length - 1}${CLOSE}`; },
    unseal(text) { return String(text ?? '').replace(/(\d+)/g, (_, i) => items[Number(i)] ?? ''); },
    strip: (text) => String(text ?? '').replace(/[]/g, ''),
  };
}

export const MERGE_NAMESPACES = ['contact', 'custom', 'company', 'user', 'location', 'right_now', 'appointment', 'calendar', 'member', 'labels', 'job'];
const KEY = '(?:(?:attributionSource|lastAttributionSource)\\.[A-Za-z]{2,30}|[a-z0-9_]{1,40}(?:\\.[a-z0-9_]{1,40})?)';
// One token. Group 3 / 4: the fallback text in double / single quotes.
export const TOKEN_SRC = `\\{\\{\\s*(${MERGE_NAMESPACES.join('|')})\\.(${KEY})\\s*(?:\\|\\s*default\\s*:\\s*(?:"([^"{}]{0,200})"|'([^'{}]{0,200})'))?\\s*\\}\\}`;
export const tokenRe = () => new RegExp(TOKEN_SRC, 'g');
// A whole token as written in a template, for the checks in the email builder: "ns.key" with or without the fallback.
export const WHOLE_TOKEN = new RegExp(`^(${MERGE_NAMESPACES.join('|')})\\.(${KEY})\\s*(?:\\|\\s*default\\s*:\\s*(?:"[^"{}]{0,200}"|'[^'{}]{0,200}'))?$`);

// The keys each namespace fills (the picker list and the template check).
export const MERGE_KEYS = {
  contact: ['name', 'first_name', 'last_name', 'email', 'phone', 'phone_raw', 'company', 'company_name', 'full_address', 'address1', 'address2', 'city', 'state', 'postal_code', 'country', 'timezone', 'date_of_birth', 'source', 'id',
    'attributionSource.sessionSource', 'attributionSource.url', 'attributionSource.campaign', 'attributionSource.utmSource', 'attributionSource.utmMedium', 'attributionSource.referrer',
    'lastAttributionSource.sessionSource', 'lastAttributionSource.url', 'lastAttributionSource.campaign', 'lastAttributionSource.utmSource', 'lastAttributionSource.utmMedium', 'lastAttributionSource.referrer'],
  company: ['name', 'domain', 'phone', 'address'],
  user: ['name', 'first_name', 'last_name', 'email'],
  location: ['name', 'full_address', 'address', 'email', 'phone', 'phone_raw', 'website', 'id'],
  right_now: ['second', 'minute', 'hour', 'hour_ampm', 'ampm', 'day_of_week', 'month_name', 'day', 'month', 'year', 'middle_endian_date', 'little_endian_date'],
  appointment: ['title', 'start_time', 'only_start_date', 'only_start_time', 'end_time', 'only_end_date', 'only_end_time', 'day_of_week', 'month', 'timezone', 'notes', 'meeting_location', 'reschedule_link', 'cancellation_link', 'add_to_calendar', 'add_to_google_calendar', 'user.name', 'user.email'],
  calendar: ['name'],
  // D-A4-118 (Batch P): the member namespace exists only with CRM_MEMBER_LOGIN_TOKEN on - merge-w15 fills login_link with a
  // freshly minted member sign-in link when the text uses it, and leaves it blank for a contact who is not a member.
  member: ['login_link', 'name', 'email'],
  // D-A1-036 (Batch R2): the workspace's own words for the three objects; merge-w15 fills them only while
  // CRM_LABELS_EVERYWHERE is on, so the tokens render blank when the rename is off.
  labels: ['contact', 'contacts', 'company', 'companies', 'opportunity', 'opportunities'],
  // Closeout 3c #75: the contact's latest field job, so a review ask can name the work that was done
  // ("We did a repair at your place — {{job.description}}"). Filled by merge-w15 from field_jobs.
  job: ['description', 'code', 'status'],
};
// Built-ins the project's own custom field of the same key wins over (they are new in W1.5; the older five keep winning, as before).
export const LEGACY_CONTACT = new Set(['name', 'first_name', 'email', 'phone', 'company']);

export const words = (name) => String(name ?? '').trim().split(/\s+/).filter(Boolean);
export const rawPhone = (p) => { const s = String(p ?? ''); const d = s.replace(/[^\d]/g, ''); return d ? (s.trim().startsWith('+') ? `+${d}` : d.length === 10 ? `+1${d}` : d.length === 11 && d[0] === '1' ? `+${d}` : d) : ''; };
export const fmt = (ms, tz, opts, locale = 'en-US') => { try { return new Intl.DateTimeFormat(locale, { timeZone: tz, ...opts }).format(new Date(ms)); } catch { return new Intl.DateTimeFormat(locale, { timeZone: 'America/New_York', ...opts }).format(new Date(ms)); } }; // W1.7 D-A1-101: locale = the workspace's outbound language
const parts = (ms, tz) => { const p = {}; try { for (const x of new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms))) p[x.type] = x.value; } catch { return parts(ms, 'America/New_York'); } return p; };

export function rightNow(ms, tz, locale = 'en-US') {
  const p = parts(ms, tz); const h = Number(p.hour);
  return { second: p.second, minute: p.minute, hour: p.hour, hour_ampm: String(h % 12 || 12), ampm: h < 12 ? 'AM' : 'PM', day_of_week: fmt(ms, tz, { weekday: 'long' }, locale), month_name: fmt(ms, tz, { month: 'long' }, locale),
    day: String(Number(p.day)), month: String(Number(p.month)), year: p.year, middle_endian_date: `${p.month}-${p.day}-${p.year}`, little_endian_date: `${p.day}-${p.month}-${p.year}` };
}
export function appointmentVars(a, cal, tz, user, links = {}, locale = 'en-US') {
  const s = Number(a.start_ms); const e = Number(a.end_ms); const z = cal?.timezone || tz;
  const date = (ms) => fmt(ms, z, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }, locale); const time = (ms) => fmt(ms, z, { hour: 'numeric', minute: '2-digit' }, locale);
  return { title: a.title || cal?.name || '', start_time: `${date(s)} ${time(s)}`, only_start_date: date(s), only_start_time: time(s), end_time: `${date(e)} ${time(e)}`, only_end_date: date(e), only_end_time: time(e),
    day_of_week: fmt(s, z, { weekday: 'long' }, locale), month: fmt(s, z, { month: 'long' }, locale), timezone: z, notes: a.notes || '', meeting_location: cal?.meeting_url || '', 'user.name': user?.name || '', 'user.email': user?.email || '',
    reschedule_link: links.manage || '', cancellation_link: links.manage || '', add_to_google_calendar: links.google || '', add_to_calendar: links.google || '' };
}

// Fills every token in `text`. `vault` seals record-derived values; call vault.unseal(result) last (renderMergeFields does it for you).
// The template must not carry marker characters of its own: strip them first (vault.strip) unless markers from this same vault are in it.
// Right-now values are the system's own and need no sealing; every other value is sealed.
export function fillTokens(text, ctx, vault, now = Date.now()) {
  const rn = rightNow(now, ctx.tz, ctx.locale);
  return String(text ?? '').replace(tokenRe(), (_, ns, key, dq, sq) => {
    let v;
    const src = ns === 'right_now' ? rn : ns === 'location' ? ctx.location : ctx[ns];
    v = src && Object.hasOwn(src, key) ? src[key] : undefined; // own keys only: "constructor" or "__proto__" is not a field
    const own = v == null ? '' : String(v);
    if (own.trim() !== '') return ns === 'right_now' ? own : vault.seal(own);
    const fallback = dq ?? sq ?? '';
    return fallback ? vault.seal(fallback) : '';
  });
}
