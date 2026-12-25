// Semrush Analytics API adapter (DATA-BRIDGE B2, option 4). Dormant: Marcos declined a paid
// Semrush plan on 2026-09-29, so nothing calls this unless SEMRUSH_API_KEY is ever set.
// The API returns semicolon-separated text, not JSON. Reads process.env directly.
//
// Env: SEMRUSH_API_KEY
const BASE = 'https://api.semrush.com/';
export const NAME = 'semrush';
export const ENV = ['SEMRUSH_API_KEY'];

export function isConfigured(env = process.env) {
  return !!env.SEMRUSH_API_KEY;
}

export function needs() {
  return { what: 'a Semrush API key (paid plan with API units)', envVar: 'SEMRUSH_API_KEY', how: 'Only if a Semrush plan is ever bought: set the key in the environment and restart. Adds the Semrush referring-domain index to the merged link view.' };
}

export function parseCsv(text) {
  const lines = String(text || '').trim().split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  if (/^ERROR/i.test(lines[0])) {
    if (/NOTHING FOUND/i.test(lines[0])) return [];
    throw new Error(`Semrush ${lines[0]}`);
  }
  const head = lines[0].split(';');
  return lines.slice(1).map((l) => { const c = l.split(';'); const o = {}; head.forEach((h, i) => { o[h.trim()] = c[i]; }); return o; });
}

const unix = (v) => (v && /^\d+$/.test(v) ? new Date(Number(v) * 1000).toISOString().slice(0, 10) : null);

// refDomains('example.com', { limit }) -> bridge rows
// export_columns per the public backlinks reports: domain_ascore, domain, backlinks_num,
// ip_address, country, first_seen, last_seen (unix seconds).
export async function refDomains(target, { limit = 100, http = fetch, env = process.env } = {}) {
  if (!isConfigured(env)) throw Object.assign(new Error('Semrush is not configured.'), { code: 'needs_credentials', needs: needs() });
  const u = new URL(BASE);
  u.searchParams.set('type', 'backlinks_refdomains');
  u.searchParams.set('key', env.SEMRUSH_API_KEY);
  u.searchParams.set('target', target);
  u.searchParams.set('target_type', 'root_domain');
  u.searchParams.set('export_columns', 'domain_ascore,domain,backlinks_num,ip_address,country,first_seen,last_seen');
  u.searchParams.set('display_limit', String(limit));
  const res = await http(u.toString());
  const text = await res.text();
  if (!res.ok && !/^ERROR/i.test(text)) throw new Error(`Semrush ${res.status}`);
  return parseCsv(text).map((r) => ({
    domain: r.domain,
    authority: r.domain_ascore == null ? null : Number(r.domain_ascore),
    spam: null,
    backlinks: r.backlinks_num == null ? null : Number(r.backlinks_num),
    firstSeen: unix(r.first_seen),
    lastSeen: unix(r.last_seen),
    anchor: null,
    country: r.country || null,
    tld: r.domain ? r.domain.split('.').pop() : null,
  }));
}
