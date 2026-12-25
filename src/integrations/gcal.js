// Google Calendar REST client for the Field two-way sync (src/field/gcal-sync.js). Pure HTTP: every call takes an
// injected `http` (fetch-shaped) so tests never touch the network. One client per account (a user's own consent).
// Tokens: { refresh_token, access_token, expires_at }. A refreshed access token is handed to `onTokens` to be persisted.
// Errors are GcalError with a `kind`: revoked (token dead), api_disabled (Calendar API off in the GCP project),
// forbidden, gone (410: sync token expired), notfound, exists (409), rate, other.
import { refreshAccessToken } from './google.js';

const API = 'https://www.googleapis.com/calendar/v3';

export class GcalError extends Error {
  constructor(message, { kind = 'other', status = 0 } = {}) { super(message); this.name = 'GcalError'; this.kind = kind; this.status = status; }
}

export function classify(status, body = {}) {
  const reason = String(body?.error?.errors?.[0]?.reason || body?.error?.status || '');
  const text = String(body?.error?.message || '');
  if (status === 401) return 'revoked';
  if (status === 403 && (/accessNotConfigured|SERVICE_DISABLED/i.test(reason) || /has not been used|is disabled/i.test(text))) return 'api_disabled';
  if (status === 403 && /rateLimitExceeded|userRateLimitExceeded|quotaExceeded/i.test(reason)) return 'rate';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'notfound';
  if (status === 409) return 'exists';
  if (status === 410) return 'gone';
  if (status === 429) return 'rate';
  return 'other';
}

export function makeClient({ tokens, http = fetch, onTokens = async () => {}, now = () => Date.now() }) {
  let cur = { ...tokens };
  async function accessToken() {
    if (cur.access_token && cur.expires_at && now() < cur.expires_at - 60000) return cur.access_token;
    if (!cur.refresh_token) throw new GcalError('Google Calendar is not connected.', { kind: 'revoked' });
    let t;
    try { t = await refreshAccessToken(cur.refresh_token, { http }); }
    catch (e) {
      // invalid_grant = revoked or expired refresh token; any 400/401 from the token endpoint means the consent is gone.
      if (e.googleError === 'invalid_grant' || e.statusCode === 400 || e.statusCode === 401) throw new GcalError('Google access was revoked or has expired.', { kind: 'revoked', status: e.statusCode });
      throw new GcalError(e.message, { kind: 'other', status: e.statusCode || 0 });
    }
    cur = { ...cur, access_token: t.access_token, expires_at: now() + Number(t.expires_in || 3600) * 1000 };
    await onTokens(cur);
    return cur.access_token;
  }
  async function call(method, path, { query, body, ifMatch } = {}) {
    const token = await accessToken();
    const url = new URL(`${API}${path}`);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    if (ifMatch) headers['If-Match'] = ifMatch;
    const res = await http(url.toString(), { method, headers, body: body ? JSON.stringify(body) : undefined });
    const json = res.status === 204 ? {} : await res.json().catch(() => ({}));
    if (!res.ok) {
      const kind = classify(res.status, json);
      throw new GcalError(`Google Calendar ${res.status}: ${json?.error?.message || 'error'}`, { kind, status: res.status });
    }
    return json;
  }
  const cal = id => `/calendars/${encodeURIComponent(id)}`;
  return {
    tokens: () => cur,
    async listCalendars() {
      const out = [];
      let pageToken;
      for (let i = 0; i < 5; i++) {
        const r = await call('GET', '/users/me/calendarList', { query: { minAccessRole: 'writer', maxResults: 100, pageToken } });
        for (const c of r.items || []) out.push({ id: c.id, summary: c.summaryOverride || c.summary || c.id, primary: !!c.primary, accessRole: c.accessRole });
        pageToken = r.nextPageToken;
        if (!pageToken) break;
      }
      return out;
    },
    // Incremental list. First pass (no syncToken) is bounded by timeMin/timeMax; later passes use only the syncToken.
    async listEvents(calendarId, { syncToken, timeMin, timeMax, maxPages = 20 } = {}) {
      const items = [];
      let pageToken; let nextSyncToken = null;
      for (let i = 0; i < maxPages; i++) {
        const query = { showDeleted: 'true', singleEvents: 'true', maxResults: 250, pageToken, ...(syncToken ? { syncToken } : { timeMin, timeMax }) };
        const r = await call('GET', `${cal(calendarId)}/events`, { query });
        items.push(...(r.items || []));
        pageToken = r.nextPageToken;
        if (!pageToken) { nextSyncToken = r.nextSyncToken || null; break; }
      }
      return { items, nextSyncToken };
    },
    insert: (calendarId, event, query) => call('POST', `${cal(calendarId)}/events`, { body: event, query }),
    patch: (calendarId, eventId, event) => call('PATCH', `${cal(calendarId)}/events/${encodeURIComponent(eventId)}`, { body: event }),
    async remove(calendarId, eventId) {
      try { await call('DELETE', `${cal(calendarId)}/events/${encodeURIComponent(eventId)}`); return true; }
      catch (e) { if (e.kind === 'notfound' || e.kind === 'gone') return false; throw e; }
    },
  };
}
