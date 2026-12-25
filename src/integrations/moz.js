// Moz Links API v2 adapter (DATA-BRIDGE B2, option 2). Dormant until MOZ_ACCESS_ID and
// MOZ_SECRET_KEY are set (free tier: 2,500 rows / month). HTTP basic auth of
// "access id:secret". Two calls are coded: url_metrics (DA / PA / spam score per target)
// and linking_root_domains (a second referring-domain index beside DataForSEO).
// Reads process.env directly (config.js is phase A's file).
//
// Env: MOZ_ACCESS_ID, MOZ_SECRET_KEY  (moz.com/products/api -> Access ID + Secret Key)
const BASE = 'https://lsapi.seomoz.com/v2/';
export const NAME = 'moz';
export const ENV = ['MOZ_ACCESS_ID', 'MOZ_SECRET_KEY'];

export function isConfigured(env = process.env) {
  return !!(env.MOZ_ACCESS_ID && env.MOZ_SECRET_KEY);
}

export function needs() {
  return { what: 'Moz Links API credentials (free tier 2,500 rows/month)', envVar: 'MOZ_ACCESS_ID, MOZ_SECRET_KEY', how: 'moz.com -> Moz API -> create an Access ID + Secret Key; set both in the environment and restart. Adds a second referring-domain index and DA/PA per domain.' };
}

function auth(env) {
  return 'Basic ' + Buffer.from(`${env.MOZ_ACCESS_ID}:${env.MOZ_SECRET_KEY}`).toString('base64');
}

async function post(path, body, { http = fetch, env = process.env } = {}) {
  if (!isConfigured(env)) throw Object.assign(new Error('Moz is not configured.'), { code: 'needs_credentials', needs: needs() });
  const res = await http(BASE + path, { method: 'POST', headers: { Authorization: auth(env), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Moz ${res.status}: ${json.message || json.error || 'error'}`);
  return json;
}

// urlMetrics(['example.com']) -> [{ target, domainAuthority, pageAuthority, spamScore, linkingRootDomains, externalLinks }]
// Response: { results: [{ page, subdomain, root_domain, domain_authority, page_authority, spam_score,
// root_domains_to_root_domain, external_pages_to_root_domain, ... }] }
export async function urlMetrics(targets, opts = {}) {
  const json = await post('url_metrics', { targets: targets.map((t) => String(t).trim()) }, opts);
  return (json.results || []).map((r, i) => ({ target: targets[i], page: r.page, domainAuthority: r.domain_authority ?? null, pageAuthority: r.page_authority ?? null, spamScore: r.spam_score ?? null, linkingRootDomains: r.root_domains_to_root_domain ?? null, externalLinks: r.external_pages_to_root_domain ?? null }));
}

// linkingRootDomains('example.com', { limit }) -> bridge rows [{ domain, authority, spam, backlinks, firstSeen, lastSeen, anchor, country, tld }]
// Response: { results: [{ root_domain, domain_authority, spam_score, external_pages_to_root_domain, ... }] }
export async function linkingRootDomains(target, { limit = 50, ...opts } = {}) {
  const json = await post('linking_root_domains', { target: String(target).trim(), target_scope: 'root_domain', limit, sort: 'domain_authority', filter: 'external' }, opts);
  return (json.results || []).map((r) => ({
    domain: r.root_domain,
    authority: r.domain_authority == null ? null : Math.round(Number(r.domain_authority)),
    spam: r.spam_score ?? null,
    backlinks: r.external_pages_to_root_domain ?? null,
    firstSeen: null,
    lastSeen: null,
    anchor: null,
    country: null,
    tld: r.root_domain ? String(r.root_domain).split('.').pop() : null,
  }));
}
