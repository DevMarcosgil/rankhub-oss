// Google Ads Search campaign builder (GHL parity wave 2, lane 13). Same rules as src/ads/meta.js: pure validation and
// request building, one explicit submit that needs the Google Ads credential, every object created PAUSED, no code path
// that enables a campaign or raises a budget. Responsive search ads: 3 to 15 headlines of at most 30 characters and 2 to 4
// descriptions of at most 90 (Google's limits); up to 3 ads per ad group (the test count GHL documents).
import { googleCreds, NEEDS } from './creds.js';

export const MAX_ADS_PER_GROUP = 3;
export const MAX_AD_GROUPS = 10;
export const MATCH_TYPES = ['BROAD', 'PHRASE', 'EXACT'];
const txt = (v, max) => String(v ?? '').trim().slice(0, max);

export function validateSpec(input = {}) {
  const errors = [];
  const name = txt(input.name, 120);
  if (!name) errors.push('Name the campaign.');
  const budget = Math.round(Number(input.daily_budget_cents));
  if (!(budget >= 100)) errors.push('Set a daily budget of at least 100 cents.');
  const groups = Array.isArray(input.ad_groups) ? input.ad_groups : [];
  if (!groups.length) errors.push('Add at least one ad group.');
  if (groups.length > MAX_AD_GROUPS) errors.push(`At most ${MAX_AD_GROUPS} ad groups.`);
  const ad_groups = groups.slice(0, MAX_AD_GROUPS).map((g, i) => {
    const at = `Ad group ${i + 1}`;
    const keywords = (Array.isArray(g.keywords) ? g.keywords : []).map((k) => ({ text: txt(typeof k === 'string' ? k : k.text, 80), match: MATCH_TYPES.includes(String(k.match || 'PHRASE').toUpperCase()) ? String(k.match || 'PHRASE').toUpperCase() : 'PHRASE' })).filter((k) => k.text);
    if (!keywords.length) errors.push(`${at}: add at least one keyword.`);
    const cpc = Math.round(Number(g.cpc_bid_cents ?? 100));
    if (!(cpc >= 1)) errors.push(`${at}: the maximum bid per click must be at least 1 cent.`);
    const adList = Array.isArray(g.ads) ? g.ads : [];
    if (!adList.length) errors.push(`${at}: add at least one ad.`);
    if (adList.length > MAX_ADS_PER_GROUP) errors.push(`${at}: at most ${MAX_ADS_PER_GROUP} ads per group.`);
    const ads = adList.slice(0, MAX_ADS_PER_GROUP).map((a, j) => {
      const an = `${at}, ad ${j + 1}`;
      const headlines = (a.headlines || []).map((h) => txt(h, 200)).filter(Boolean);
      const descriptions = (a.descriptions || []).map((d) => txt(d, 400)).filter(Boolean);
      if (headlines.length < 3 || headlines.length > 15) errors.push(`${an}: use 3 to 15 headlines.`);
      if (headlines.some((h) => h.length > 30)) errors.push(`${an}: a headline is over 30 characters.`);
      if (descriptions.length < 2 || descriptions.length > 4) errors.push(`${an}: use 2 to 4 descriptions.`);
      if (descriptions.some((d) => d.length > 90)) errors.push(`${an}: a description is over 90 characters.`);
      const url = txt(a.final_url, 1000);
      if (!/^https:\/\/\S+$/i.test(url)) errors.push(`${an}: the final URL must be a https address.`);
      return { headlines, descriptions, final_url: url };
    });
    return { name: txt(g.name, 120) || `Ad group ${i + 1}`, cpc_bid_cents: cpc, keywords, ads };
  });
  return { spec: { name, daily_budget_cents: budget, ad_groups }, daily_budget_cents: Number.isFinite(budget) ? budget : 0, errors };
}

const micros = (cents) => String(cents * 10000); // 1 cent = 10,000 micros

/** Ordered REST mutate calls. `ref` is replaced by the resourceName an earlier call returned. */
export function buildCalls(spec, { customerId }) {
  const base = `customers/${customerId}`;
  const calls = [
    { key: 'budget', path: `/${base}/campaignBudgets:mutate`, body: { operations: [{ create: { name: `${spec.name} budget`, amountMicros: micros(spec.daily_budget_cents), deliveryMethod: 'STANDARD', explicitlyShared: false } }] } },
    { key: 'campaign', path: `/${base}/campaigns:mutate`, body: { operations: [{ create: { name: spec.name, status: 'PAUSED', advertisingChannelType: 'SEARCH', campaignBudget: { ref: 'budget' }, maximizeClicks: {}, networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false }, containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING' } }] } },
  ];
  spec.ad_groups.forEach((g, i) => {
    calls.push({ key: `group${i}`, path: `/${base}/adGroups:mutate`, body: { operations: [{ create: { name: g.name, campaign: { ref: 'campaign' }, status: 'PAUSED', type: 'SEARCH_STANDARD', cpcBidMicros: micros(g.cpc_bid_cents) } }] } });
    calls.push({ key: `kw${i}`, path: `/${base}/adGroupCriteria:mutate`, body: { operations: g.keywords.map((k) => ({ create: { adGroup: { ref: `group${i}` }, status: 'ENABLED', keyword: { text: k.text, matchType: k.match } } })) } });
    g.ads.forEach((a, j) => calls.push({ key: `ad${i}_${j}`, path: `/${base}/adGroupAds:mutate`, body: { operations: [{ create: { adGroup: { ref: `group${i}` }, status: 'PAUSED', ad: { finalUrls: [a.final_url], responsiveSearchAd: { headlines: a.headlines.map((text) => ({ text })), descriptions: a.descriptions.map((text) => ({ text })) } } } }] } }));
  });
  return calls;
}

const API = 'https://googleads.googleapis.com/v21';
const sub = (v, names) => (v && typeof v === 'object' ? (v.ref ? names[v.ref] : Array.isArray(v) ? v.map((x) => sub(x, names)) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sub(x, names)]))) : v);

export function headers(c) {
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}`, 'developer-token': c.developerToken, ...(c.loginCustomerId ? { 'login-customer-id': c.loginCustomerId } : {}) };
}

/** Sends the calls. Needs the Google Ads credential. Everything is created PAUSED. */
export async function submit(spec, { http = globalThis.fetch } = {}) {
  const c = googleCreds();
  if (!c) throw Object.assign(new Error(`needs ${NEEDS.google.envVar}`), { code: 'needs_credentials', needs: NEEDS.google });
  const calls = buildCalls(spec, c);
  const names = {};
  for (const call of calls) {
    // Keywords (kw*) are criteria inside a paused ad group; every other object must be PAUSED.
    if (!call.key.startsWith('kw')) for (const op of call.body.operations) if (op.create.status && op.create.status !== 'PAUSED') throw new Error('Refusing to send a non-paused object');
    const res = await http(`${API}${call.path}`, { method: 'POST', headers: headers(c), body: JSON.stringify(sub(call.body, names)) });
    const json = await res.json().catch(() => ({}));
    const rn = json?.results?.[0]?.resourceName;
    if (!res.ok || !rn) throw Object.assign(new Error(`Google Ads ${res.status}: ${String(json?.error?.message || JSON.stringify(json)).replace(c.token, '[token]').replace(c.developerToken, '[token]').slice(0, 300)}`), { code: 'google_error', created: { ...names } });
    names[call.key] = rn;
  }
  return names;
}
