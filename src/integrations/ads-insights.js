// Read-only ad numbers from Google Ads and Meta (GHL parity wave 2, lane 18; GHL-365, 367, 368, 017). Nothing is called until a
// key exists, and none does today, so each client refuses with kind 'needs_key'. The calls follow the providers' public
// REST shapes and have NOT been run against a live account; they are tested with fake http only. Versions are named
// constants so a retired one is a one-line change. `http` is injectable (fetch-shaped).
//   Meta    META_ADS_TOKEN (a token with ads_read), the account id from settings.
//   Google  GOOGLE_ADS_DEVELOPER_TOKEN + GOOGLE_ADS_REFRESH_TOKEN (with the existing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET),
//           optional GOOGLE_ADS_LOGIN_CUSTOMER_ID for a manager account.
import { config } from '../config.js';
import { metaRows, googleRows } from '../crm/ads-rules.js';

export const META_VERSION = 'v21.0';
export const GOOGLE_ADS_VERSION = 'v19';
export class AdsError extends Error { constructor(message, { kind = 'other', status = 0 } = {}) { super(message); this.name = 'AdsError'; this.kind = kind; this.status = status; } }
export const keyNames = { meta: ['META_ADS_TOKEN'], google: ['GOOGLE_ADS_DEVELOPER_TOKEN', 'GOOGLE_ADS_REFRESH_TOKEN'] };
export function adsConfigured(provider, env = process.env) {
  if (provider === 'meta') return !!env.META_ADS_TOKEN;
  return !!(env.GOOGLE_ADS_DEVELOPER_TOKEN && env.GOOGLE_ADS_REFRESH_TOKEN && config.google.clientId && config.google.clientSecret);
}
const needKey = (provider) => new AdsError(`${provider === 'meta' ? 'Meta Ads' : 'Google Ads'} is not connected: ${keyNames[provider].join(' and ')} ${provider === 'google' ? 'and the Google client keys ' : ''}are not set.`, { kind: 'needs_key' });
const classify = (s) => (s === 401 || s === 403 ? 'revoked' : s === 429 ? 'rate' : 'other');

let factory = null;
export const setAdsFactory = (fn) => { factory = fn; };
// -> { days({ account, from, to }) -> [{ campaign_id, campaign, day, spend_cents, impressions, clicks, conversions }] }  (from/to are YYYY-MM-DD)
export function makeAds(provider, { env = process.env, http = fetch } = {}) {
  if (factory) return factory(provider);
  if (provider === 'meta') {
    return {
      async days({ account, from, to }) {
        if (!adsConfigured('meta', env)) throw needKey('meta');
        const rows = [];
        let url = `https://graph.facebook.com/${META_VERSION}/act_${encodeURIComponent(account)}/insights?${new URLSearchParams({ level: 'campaign', time_increment: '1', fields: 'campaign_id,campaign_name,spend,impressions,clicks,actions', time_range: JSON.stringify({ since: from, until: to }), limit: '500', access_token: env.META_ADS_TOKEN })}`;
        for (let page = 0; url && page < 20; page++) {
          const res = await http(url);
          const json = await res.json().catch(() => ({}));
          if (!res.ok) throw new AdsError(`Meta ${res.status}: ${json?.error?.message || 'error'}`, { kind: classify(res.status), status: res.status });
          rows.push(...metaRows(json));
          url = json?.paging?.next || null;
        }
        return rows;
      },
    };
  }
  return {
    async days({ account, from, to }) {
      if (!adsConfigured('google', env)) throw needKey('google');
      const { refreshAccessToken } = await import('./google.js');
      let token;
      try { token = (await refreshAccessToken(env.GOOGLE_ADS_REFRESH_TOKEN, { http })).access_token; }
      catch (e) { throw new AdsError(`Google sign-in failed: ${e.message}`, { kind: 'revoked' }); }
      const query = `SELECT campaign.id, campaign.name, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM campaign WHERE segments.date BETWEEN '${from}' AND '${to}'`;
      const res = await http(`https://googleads.googleapis.com/${GOOGLE_ADS_VERSION}/customers/${encodeURIComponent(account)}/googleAds:searchStream`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'developer-token': env.GOOGLE_ADS_DEVELOPER_TOKEN, 'Content-Type': 'application/json', ...(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID ? { 'login-customer-id': env.GOOGLE_ADS_LOGIN_CUSTOMER_ID } : {}) }, body: JSON.stringify({ query }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new AdsError(`Google Ads ${res.status}: ${(Array.isArray(json) ? json[0] : json)?.error?.message || 'error'}`, { kind: classify(res.status), status: res.status });
      return googleRows(json);
    },
  };
}
