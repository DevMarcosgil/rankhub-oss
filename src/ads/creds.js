// Ad platform credentials (GHL parity wave 2, lane 13). None exist yet, so every ad call is "built, needs a key".
// Per project (Connections kinds adsmeta / adsgoogle) or, for the internal workspace only, environment variables.
//   adsmeta    ADS_META_TOKEN (ads_management + pages_read_engagement), ADS_META_ACCOUNT (act id, digits), ADS_META_PAGE (Page id), ADS_META_PIXEL (dataset id, for conversions)
//   adsgoogle  ADS_GOOGLE_TOKEN (OAuth access token, adwords scope), ADS_GOOGLE_DEVELOPER_TOKEN, ADS_GOOGLE_CUSTOMER_ID (digits),
//              ADS_GOOGLE_LOGIN_CUSTOMER_ID (manager account, optional), ADS_GOOGLE_CONVERSION_ACTION (id, for offline conversions)
// A Google Ads developer token needs Google's approval (see the google-ads-tooling-blocked-on-developer-token note).
import { currentContext } from '../context.js';
import { config } from '../config.js';

const internal = () => {
  const s = currentContext();
  return !(s.workspaceId && s.workspacePlan !== 'internal') && !(!s.workspaceId && config.isProd());
};
const env = (n) => process.env[n] || '';

export const NEEDS = {
  meta: { what: 'Meta Marketing API access', envVar: 'ADS_META_TOKEN, ADS_META_ACCOUNT, ADS_META_PAGE', how: 'Meta for Developers: a System User or user token with ads_management on the ad account, the ad account number, and the Facebook Page id the ads run from.' },
  google: { what: 'Google Ads API access', envVar: 'ADS_GOOGLE_TOKEN, ADS_GOOGLE_DEVELOPER_TOKEN, ADS_GOOGLE_CUSTOMER_ID', how: 'A Google Ads developer token (needs Google approval), an OAuth access token with the adwords scope, and the 10-digit customer id.' },
};

export function metaCreds() {
  const saved = currentContext().connections?.adsmeta;
  const c = saved || (internal() ? { token: env('ADS_META_TOKEN'), adAccountId: env('ADS_META_ACCOUNT'), pageId: env('ADS_META_PAGE'), pixelId: env('ADS_META_PIXEL') } : null);
  return c && c.token && /^\d{5,20}$/.test(String(c.adAccountId || '')) ? { token: c.token, adAccountId: String(c.adAccountId), pageId: String(c.pageId || ''), pixelId: String(c.pixelId || '') } : null;
}

export function googleCreds() {
  const saved = currentContext().connections?.adsgoogle;
  const c = saved || (internal() ? { token: env('ADS_GOOGLE_TOKEN'), developerToken: env('ADS_GOOGLE_DEVELOPER_TOKEN'), customerId: env('ADS_GOOGLE_CUSTOMER_ID'), loginCustomerId: env('ADS_GOOGLE_LOGIN_CUSTOMER_ID'), conversionAction: env('ADS_GOOGLE_CONVERSION_ACTION') } : null);
  return c && c.token && c.developerToken && /^\d{10}$/.test(String(c.customerId || '').replace(/-/g, '')) ? { token: c.token, developerToken: c.developerToken, customerId: String(c.customerId).replace(/-/g, ''), loginCustomerId: String(c.loginCustomerId || '').replace(/-/g, ''), conversionAction: String(c.conversionAction || '') } : null;
}

export const status = () => ({ meta: !!metaCreds(), google: !!googleCreds() });
