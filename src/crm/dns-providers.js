// DNS hosts behind one small interface (GHL parity W2.5, Batch R2: GHL-132, GHL-129). Until now the DNS push in
// sender-w24.js talked to Cloudflare only. The record decisions live here once — a record that is already there is
// left alone, a different record of a kind that must be unique (SPF, DMARC, or anything at a CNAME's name) is a
// conflict a person must settle by hand, and anything else missing is created. RankHub never edits or deletes a
// DNS record. Each host is an adapter { list(zone, name), create(zone, record) } working in full record names;
// tests swap the HTTP seam (setHttp) so nothing reaches a real host.
const CF = 'https://api.cloudflare.com/client/v4';
const HOSTINGER = 'https://developers.hostinger.com/api/dns/v1';

let testHttp = null; // tests: setHttp(fake) so nothing reaches a DNS host
export function setHttp(fn) { testHttp = fn || null; }
const httpFor = () => testHttp || fetch;

const unquote = (s) => String(s || '').replace(/^"|"$/g, '').replace(/"\s*"/g, '').trim();
export const normRecordValue = (s) => unquote(s).replace(/\s+/g, ' ').toLowerCase();
export const recordPlaceholder = (r) => /^\(|<selector>/.test(String(r.value || '') + String(r.name || '')) || !r.value;

/**
 * Pure: what to do with one wanted record, given the records the host already has at that name.
 * wanted: { type, name, value }; existing: [{ type, content }] at that name (any type).
 */
export function planRecordAction(wanted, existing) {
  const same = (existing || []).filter((h) => h.type === wanted.type);
  if (same.some((h) => normRecordValue(h.content) === normRecordValue(wanted.value))) return { state: 'exists', detail: 'Already there' };
  const blocking = wanted.key === 'spf' ? same.find((h) => /^v=spf1/i.test(unquote(h.content)))
    : wanted.key === 'dmarc' ? same.find((h) => /^v=dmarc1/i.test(unquote(h.content)))
    : wanted.type === 'CNAME' ? (existing || []).find((h) => ['CNAME', 'A', 'AAAA', 'TXT'].includes(h.type)) : null;
  if (blocking) return { state: 'conflict', detail: `A different ${blocking.type} record is already there. Edit it by hand; RankHub never changes an existing record.` };
  return { state: 'create', detail: 'Created' };
}

/**
 * Push a set of wanted records ({ key, label, type, name, value }) into one zone through an adapter, creating only
 * what is missing. Returns the per-record results in the sender page's shape.
 */
export async function pushRecords(adapter, zoneName, records) {
  const zone = String(zoneName || '').toLowerCase();
  const results = [];
  for (const rec of records) {
    const name = String(rec.name).toLowerCase();
    const base = { key: rec.key, label: rec.label, type: rec.type, name };
    if (recordPlaceholder(rec)) { results.push({ ...base, state: 'skipped', detail: 'Needs a value from your email provider first (save the DKIM selector and value on the domain)' }); continue; }
    if (name !== zone && !name.endsWith(`.${zone}`)) { results.push({ ...base, state: 'skipped', detail: `Not inside the connected zone ${zone}` }); continue; }
    try {
      const have = await adapter.list(zone, name);
      const plan = planRecordAction({ ...rec, name }, have);
      if (plan.state !== 'create') { results.push({ ...base, state: plan.state, detail: plan.detail }); continue; }
      await adapter.create(zone, { type: rec.type, name, value: rec.value });
      results.push({ ...base, state: 'created', detail: 'Created' });
    } catch (e) { results.push({ ...base, state: 'error', detail: String(e.message).slice(0, 160) }); }
  }
  return results;
}

async function cfCall(token, path, { method = 'GET', body } = {}) {
  const res = await httpFor()(`${CF}${path}`, { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.success === false) throw new Error(String(j.errors?.[0]?.message || `request failed (${res.status})`).slice(0, 200));
  return j;
}
/** Cloudflare: names are full; the zone is found by its id (kept on the connection row). */
export function cloudflareAdapter(token, zoneId) {
  return {
    provider: 'cloudflare',
    async list(zone, name) {
      const r = await cfCall(token, `/zones/${zoneId}/dns_records?${new URLSearchParams({ name, per_page: '100' })}`);
      return (r.result || []).map((h) => ({ type: h.type, content: h.content }));
    },
    async create(zone, rec) {
      await cfCall(token, `/zones/${zoneId}/dns_records`, { method: 'POST', body: { type: rec.type, name: rec.name, content: rec.value, ttl: 1, ...(rec.type === 'CNAME' ? { proxied: false } : {}), comment: 'Created by RankHub' } });
    },
  };
}

async function hostingerCall(token, path, { method = 'GET', body } = {}) {
  const res = await httpFor()(`${HOSTINGER}${path}`, { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String(j.message || `request failed (${res.status})`).slice(0, 200));
  return j;
}
const relName = (zone, name) => (name === zone ? '@' : name.slice(0, name.length - zone.length - 1));
const fqdn = (zone, name) => (!name || name === '@' ? zone : `${name}.${zone}`);
/** Hostinger's zone answer is a bare array of record SETS: { name (relative, '@' at the top), type, ttl, records: [{ content, is_disabled }] }. Flatten to the { type, content } rows the shared engine compares. */
export function hostingerSets(r) {
  const all = Array.isArray(r) ? r : (r?.data || r?.records || []);
  const out = [];
  for (const h of all) {
    if (Array.isArray(h.records)) for (const sub of h.records) out.push({ name: String(h.name || '@'), type: h.type, content: sub?.content });
    else if (h.content !== undefined) out.push({ name: String(h.name || '@'), type: h.type, content: h.content });
  }
  return out;
}
/** Hostinger: the zone is the domain name itself and record names are relative to it ('@' at the top). */
export function hostingerAdapter(token) {
  return {
    provider: 'hostinger',
    async list(zone, name) {
      const r = await hostingerCall(token, `/zones/${encodeURIComponent(zone)}`);
      return hostingerSets(r).filter((h) => fqdn(zone, h.name) === name).map((h) => ({ type: h.type, content: h.content }));
    },
    async create(zone, rec) {
      // Hostinger creates through a zone update: PUT with overwrite off, so an existing set is appended to, never replaced.
      await hostingerCall(token, `/zones/${encodeURIComponent(zone)}`, { method: 'PUT', body: { overwrite: false, zone: [{ name: relName(zone, rec.name), type: rec.type, ttl: 3600, records: [{ content: rec.value }] }] } });
    },
  };
}
/** Check a Hostinger token + zone the way saveDnsConnection checks a Cloudflare one. Returns the zone's name. */
export async function hostingerZone(token, zone) {
  const r = await hostingerCall(token, `/zones/${encodeURIComponent(zone)}`);
  return { name: zone, records: hostingerSets(r).length };
}

/** The adapter for a saved crm_dns_connections row. The secret unseals to { api_token }. */
export function adapterFor(row, token) {
  return row.provider === 'hostinger' ? hostingerAdapter(token) : cloudflareAdapter(token, row.zone_id);
}
export const PROVIDERS = ['cloudflare', 'hostinger'];
