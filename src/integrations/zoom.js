// Zoom meeting links for calendar bookings (GHL parity wave 2, lane 18; GHL-063). Server-to-server OAuth: the owner makes a
// Zoom "Server-to-Server OAuth" app and sets ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID and ZOOM_CLIENT_SECRET. No such keys exist today,
// so every call here refuses with kind 'needs_key' and nothing leaves the server. `http` is injectable (fetch-shaped) so
// tests never touch the network.
import { config } from '../config.js';

export class ZoomError extends Error {
  constructor(message, { kind = 'other', status = 0 } = {}) { super(message); this.name = 'ZoomError'; this.kind = kind; this.status = status; }
}
export const zoomConfigured = (cfg = config.zoom) => !!(cfg?.accountId && cfg.clientId && cfg.clientSecret);

export function makeZoom({ cfg = config.zoom, http = fetch, now = () => Date.now() } = {}) {
  let tok = null;
  async function token() {
    if (tok && now() < tok.exp - 60000) return tok.value;
    if (!zoomConfigured(cfg)) throw new ZoomError('Zoom is not connected: the Zoom keys are not set.', { kind: 'needs_key' });
    const res = await http(`https://zoom.us/oauth/token?${new URLSearchParams({ grant_type: 'account_credentials', account_id: cfg.accountId })}`, {
      method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}` },
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) throw new ZoomError(`Zoom sign-in ${res.status}: ${json.reason || json.error || 'refused'}`, { kind: res.status === 400 || res.status === 401 ? 'revoked' : 'other', status: res.status });
    tok = { value: json.access_token, exp: now() + Number(json.expires_in || 3600) * 1000 };
    return tok.value;
  }
  return {
    // -> { id, join_url }. startIso is an ISO instant; timezone is the calendar's IANA zone (shown in Zoom's invite).
    async createMeeting({ topic, startIso, minutes, timezone }) {
      const t = await token();
      const res = await http('https://api.zoom.us/v2/users/me/meetings', {
        method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: String(topic).slice(0, 200), type: 2, start_time: startIso.replace(/\.\d{3}Z$/, 'Z'), duration: Math.max(1, Math.round(minutes)), timezone, settings: { join_before_host: false, waiting_room: true } }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.status === 401) tok = null;
      if (!res.ok || !json.join_url) throw new ZoomError(`Zoom ${res.status}: ${json.message || 'meeting not created'}`, { kind: res.status === 401 || res.status === 403 ? 'revoked' : res.status === 429 ? 'rate' : 'other', status: res.status });
      return { id: String(json.id), join_url: String(json.join_url) };
    },
  };
}
