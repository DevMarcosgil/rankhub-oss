// GoHighLevel CRM reads for the Reports "contacts and pipeline" widget (G109). READ-ONLY: only GET and
// the POST /contacts/search query endpoint (a search, it changes nothing). Same credentials and browser
// User-Agent as src/integrations/ghl.js (LeadConnector sits behind Cloudflare). Never messages a contact.
import { config } from '../config.js';
import { connectionFor } from '../connections.js';

export function isConfigured() { const c = connectionFor('ghl'); return !!(c?.token && c?.locationId); }

const BASE = 'https://services.leadconnectorhq.com';
const VERSION = '2021-07-28';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const MAX_PAGES = 5; // 100 opportunities per page, 500 per pipeline

export function needs() {
  return { what: 'GoHighLevel private integration token and location', envVar: 'GHL_PIT, GHL_LOCATION_ID', how: 'GoHighLevel > Settings > Private Integrations: a token with contacts.readonly and opportunities.readonly; add both env vars and restart.' };
}

async function ghlGet(path, { method = 'GET', body, http = fetch } = {}) {
  const c = connectionFor('ghl');
  if (!c) throw new Error('Connect GoHighLevel for this project');
  const res = await http(BASE + path, { method, headers: { Authorization: `Bearer ${c.token}`, Version: VERSION, Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': UA }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GHL ${res.status}: ${json.message || JSON.stringify(json).slice(0, 200)}`);
  return json;
}

const totalOf = (j) => {
  const t = j?.total ?? j?.meta?.total;
  return t == null ? null : Number(t);
};

// { contacts, newContacts, pipelines, open, openValue, won, lost, stages[], truncated }
export async function crmSnapshot({ days = 30, http, now = new Date() } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('GoHighLevel is not configured'), { code: 'needs_credentials' });
  const loc = connectionFor('ghl').locationId;
  const all = await ghlGet('/contacts/search', { method: 'POST', http, body: { locationId: loc, pageLimit: 1 } });
  let newContacts = null;
  try {
    const since = new Date(now.getTime() - days * 86400000).toISOString();
    const recent = await ghlGet('/contacts/search', { method: 'POST', http, body: { locationId: loc, pageLimit: 1, filters: [{ field: 'dateAdded', operator: 'range', value: { gte: since, lte: now.toISOString() } }] } });
    newContacts = totalOf(recent);
  } catch { newContacts = null; }
  const pj = await ghlGet(`/opportunities/pipelines?locationId=${encodeURIComponent(loc)}`, { http });
  const pipelines = pj.pipelines || [];
  const stages = [];
  let open = 0; let openValue = 0; let won = 0; let lost = 0; let truncated = false;
  for (const p of pipelines) {
    const byStage = new Map((p.stages || []).map((s) => [s.id, { pipeline: p.name, stage: s.name, open: 0, value: 0, won: 0, lost: 0 }]));
    for (let page = 1; page <= MAX_PAGES; page++) {
      const oj = await ghlGet(`/opportunities/search?location_id=${encodeURIComponent(loc)}&pipeline_id=${encodeURIComponent(p.id)}&limit=100&page=${page}`, { http });
      const list = oj.opportunities || [];
      for (const o of list) {
        const row = byStage.get(o.pipelineStageId) || (() => { const r = { pipeline: p.name, stage: 'unknown stage', open: 0, value: 0, won: 0, lost: 0 }; byStage.set(o.pipelineStageId, r); return r; })();
        const status = String(o.status || 'open').toLowerCase();
        if (status === 'won') { row.won++; won++; } else if (status === 'lost' || status === 'abandoned') { row.lost++; lost++; } else { row.open++; open++; const v = Number(o.monetaryValue || 0); row.value += v; openValue += v; }
      }
      const total = totalOf(oj);
      if (list.length < 100 || (total != null && page * 100 >= total)) break;
      if (page === MAX_PAGES) truncated = true;
    }
    stages.push(...byStage.values());
  }
  return { contacts: totalOf(all), newContacts, pipelines: pipelines.length, open, openValue, won, lost, stages, truncated };
}
