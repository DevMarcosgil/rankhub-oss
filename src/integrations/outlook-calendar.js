// Outlook / Office 365 calendar through Microsoft Graph (GHL parity wave 2, lane 18; GHL-060). One client per connected
// person (their own consent). It reads when they are busy, and writes our bookings to their calendar. Nothing runs until the
// owner registers a Microsoft app and sets MS_CLIENT_ID and MS_CLIENT_SECRET (none exist today): authUrl() and every call
// refuse with kind 'needs_key'. `http` is injectable (fetch-shaped) so tests never touch the network.
//   Tokens: { refresh_token, access_token, expires_at }; a refreshed set goes to `onTokens` to be stored.
//   Errors are OutlookError with a kind: needs_key, revoked (token dead), forbidden, notfound, rate, other.
import { config } from '../config.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
export const SCOPES = 'offline_access Calendars.ReadWrite User.Read';

export class OutlookError extends Error {
  constructor(message, { kind = 'other', status = 0 } = {}) { super(message); this.name = 'OutlookError'; this.kind = kind; this.status = status; }
}
export const outlookConfigured = (cfg = config.microsoft) => !!(cfg?.clientId && cfg.clientSecret);
const tokenUrl = (cfg) => `https://login.microsoftonline.com/${encodeURIComponent(cfg.tenant || 'common')}/oauth2/v2.0/token`;
export const classify = (status) => (status === 401 ? 'revoked' : status === 403 ? 'forbidden' : status === 404 ? 'notfound' : status === 429 ? 'rate' : 'other');

export function authUrl({ state, redirectUri, cfg = config.microsoft }) {
  if (!outlookConfigured(cfg)) throw new OutlookError('Outlook is not connected: the Microsoft app keys are not set.', { kind: 'needs_key' });
  return `https://login.microsoftonline.com/${encodeURIComponent(cfg.tenant || 'common')}/oauth2/v2.0/authorize?${new URLSearchParams({ client_id: cfg.clientId, response_type: 'code', redirect_uri: redirectUri, response_mode: 'query', scope: SCOPES, state })}`;
}
async function tokenCall(cfg, http, params) {
  const res = await http(tokenUrl(cfg), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, scope: SCOPES, ...params }).toString() });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) throw new OutlookError(`Microsoft sign-in ${res.status}: ${json.error_description?.split('\n')[0] || json.error || 'refused'}`, { kind: json.error === 'invalid_grant' || res.status === 400 || res.status === 401 ? 'revoked' : 'other', status: res.status });
  return json;
}
export async function exchangeCode({ code, redirectUri, cfg = config.microsoft, http = fetch, now = () => Date.now() }) {
  if (!outlookConfigured(cfg)) throw new OutlookError('Outlook is not connected: the Microsoft app keys are not set.', { kind: 'needs_key' });
  const t = await tokenCall(cfg, http, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  return { refresh_token: t.refresh_token, access_token: t.access_token, expires_at: now() + Number(t.expires_in || 3600) * 1000 };
}

const isoZ = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
// An event's time as Graph wants it: { dateTime, timeZone } in UTC.
const when = (ms) => ({ dateTime: new Date(ms).toISOString().replace(/Z$/, ''), timeZone: 'UTC' });
const parseGraphTime = (t) => Date.parse(`${String(t?.dateTime || '').replace(/Z$/, '')}Z`);

export function makeClient({ tokens, cfg = config.microsoft, http = fetch, onTokens = async () => {}, now = () => Date.now() }) {
  let cur = { ...tokens };
  async function accessToken() {
    if (cur.access_token && cur.expires_at && now() < cur.expires_at - 60000) return cur.access_token;
    if (!outlookConfigured(cfg)) throw new OutlookError('Outlook is not connected: the Microsoft app keys are not set.', { kind: 'needs_key' });
    if (!cur.refresh_token) throw new OutlookError('Outlook access was removed. Connect it again.', { kind: 'revoked' });
    const t = await tokenCall(cfg, http, { grant_type: 'refresh_token', refresh_token: cur.refresh_token });
    cur = { ...cur, access_token: t.access_token, refresh_token: t.refresh_token || cur.refresh_token, expires_at: now() + Number(t.expires_in || 3600) * 1000 };
    await onTokens(cur);
    return cur.access_token;
  }
  async function call(method, path, { body, headers } = {}) {
    const token = await accessToken();
    const res = await http(path.startsWith('http') ? path : `${GRAPH}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const json = res.status === 204 ? {} : await res.json().catch(() => ({}));
    if (!res.ok) throw new OutlookError(`Outlook ${res.status}: ${json?.error?.message || 'error'}`, { kind: classify(res.status), status: res.status });
    return json;
  }
  return {
    provider: 'outlook',
    tokens: () => cur,
    // The person's own address, to label the connection.
    async whoami() { const j = await call('GET', '/me?$select=mail,userPrincipalName'); return j.mail || j.userPrincipalName || ''; },
    // -> [{ uid, start_ms, end_ms }] for every non-free event overlapping [fromMs, toMs).
    async busy(fromMs, toMs) {
      const out = [];
      let url = `/me/calendarView?${new URLSearchParams({ startDateTime: isoZ(fromMs), endDateTime: isoZ(toMs), $select: 'id,start,end,showAs,isCancelled', $top: '200' })}`;
      for (let page = 0; url && page < 10; page++) {
        const j = await call('GET', url, { headers: { Prefer: 'outlook.timezone="UTC"' } });
        for (const e of j.value || []) {
          if (e.isCancelled || e.showAs === 'free') continue;
          const s = parseGraphTime(e.start); const en = parseGraphTime(e.end);
          if (Number.isFinite(s) && Number.isFinite(en) && en > s) out.push({ uid: String(e.id), start_ms: s, end_ms: en });
        }
        url = j['@odata.nextLink'] || null;
      }
      return out;
    },
    async createEvent({ title, startMs, endMs, description = '' }) {
      const j = await call('POST', '/me/events', { body: { subject: title, body: { contentType: 'text', content: description }, start: when(startMs), end: when(endMs) } });
      return String(j.id);
    },
    // Batch R2 S-347: a Teams online meeting for one booking; returns the join address ('' when Graph made none).
    async createOnlineMeeting({ title, startMs, endMs, description = '' }) {
      const j = await call('POST', '/me/events', { body: { subject: title, body: { contentType: 'text', content: description }, start: when(startMs), end: when(endMs), isOnlineMeeting: true, onlineMeetingProvider: 'teamsForBusiness' } });
      return String(j.onlineMeeting?.joinUrl || '');
    },
    async updateEvent(id, { title, startMs, endMs, description = '' }) {
      await call('PATCH', `/me/events/${encodeURIComponent(id)}`, { body: { subject: title, body: { contentType: 'text', content: description }, start: when(startMs), end: when(endMs) } });
    },
    async deleteEvent(id) {
      try { await call('DELETE', `/me/events/${encodeURIComponent(id)}`); } catch (e) { if (e.kind !== 'notfound') throw e; }
    },
  };
}
