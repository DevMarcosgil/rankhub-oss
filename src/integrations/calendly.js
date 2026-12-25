// Calendly API client (Batch R2 D-A2-037): a person connects Calendly with a personal access token (Calendly > Integrations >
// API & webhooks). Calendly has no event-create API for other apps, so this client is busy-only by design: it reads the person's
// scheduled events so bookings never land on top of them, and its write methods refuse honestly instead of pretending.
// The http function is injectable for tests. No key exists in the app configuration: the token is the person's own, sealed on
// their connection row by calendar-connections.js.
export class CalendlyError extends Error {
  constructor(message, { kind = 'other', status = 0 } = {}) { super(message); this.name = 'CalendlyError'; this.kind = kind; this.status = status; }
}
const classify = (status) => (status === 401 ? 'revoked' : status === 403 ? 'forbidden' : status === 404 ? 'notfound' : status === 429 ? 'rate' : 'other');
const API = 'https://api.calendly.com';

export function makeClient({ token, http = fetch } = {}) {
  if (!token) throw new CalendlyError('Calendly is not connected.', { kind: 'revoked' });
  async function call(path) {
    let res;
    try { res = await http(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }); }
    catch (e) { throw new CalendlyError(`Calendly could not be reached: ${e.message}`, { kind: 'other' }); }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new CalendlyError(`Calendly ${res.status}: ${json?.title || json?.message || 'error'}`, { kind: classify(res.status), status: res.status });
    return json;
  }
  return {
    async whoami() {
      const me = await call('/users/me');
      return me?.resource?.email || me?.resource?.name || 'Calendly';
    },
    // The person's active scheduled events inside [fromMs, toMs), as busy spans. Cancelled events never block.
    async busy(fromMs, toMs) {
      const me = await call('/users/me');
      const org = me?.resource?.current_organization;
      if (!org) throw new CalendlyError('This Calendly account has no organization to read events from.', { kind: 'other' });
      const out = [];
      let pageToken = '';
      for (let i = 0; i < 5; i++) {
        const qs = new URLSearchParams({ organization: org, min_start_time: new Date(fromMs).toISOString(), max_start_time: new Date(toMs).toISOString(), status: 'active', count: '100' });
        if (pageToken) qs.set('page_token', pageToken);
        const r = await call(`/scheduled_events?${qs}`);
        for (const e of r.collection || []) {
          const start_ms = Date.parse(e.start_time); const end_ms = Date.parse(e.end_time);
          if (Number.isFinite(start_ms) && Number.isFinite(end_ms)) out.push({ uid: String(e.uri || '').split('/').pop() || `${start_ms}`, start_ms, end_ms });
        }
        pageToken = r.pagination?.next_page_token || '';
        if (!pageToken) break;
      }
      return out;
    },
    // Calendly offers no way for another app to create, change or delete its events. Refused, never faked.
    async createEvent() { throw new CalendlyError('Calendly does not let other apps create events. It is connected for busy time only.', { kind: 'not_supported' }); },
    async updateEvent() { throw new CalendlyError('Calendly does not let other apps change its events. It is connected for busy time only.', { kind: 'not_supported' }); },
    async deleteEvent() { throw new CalendlyError('Calendly does not let other apps delete its events. It is connected for busy time only.', { kind: 'not_supported' }); },
  };
}
