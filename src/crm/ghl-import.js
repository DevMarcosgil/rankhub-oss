// GoHighLevel -> native CRM import (pipelines, stages, opportunities of every status, their contacts, optionally every
// contact of the location, and workflows as draft shells: the GHL API exposes no workflow steps).
//
// READ-ONLY toward GoHighLevel: the only HTTP method this module can send is GET (ghlGet refuses anything
// else). It never creates, updates or deletes anything in GHL and never messages a contact.
//
// Sources (the env vars deploy.py already sets; operator credentials, so only an internal workspace runs it):
//   realty   GHL_PIT_REALTY + GHL_LOCATION_ID_REALTY  -> project acmeproperty.example
//   main     GHL_PIT + GHL_LOCATION_ID                 -> per pipeline by name (BRAND_RULES), default
//                                                          acmeroofing.example
//   wsg      GHL_PIT_WSG + GHL_LOCATION_ID_WSG         -> project acmeroofing.example (Legacy Services Group:
//                                                          every pipeline, contact and workflow), and every
//                                                          contact it imports gets the CRM tag "wsg"
// Workflows from every source import as disabled draft shells: never published, never triggered, never send.
// Upsert by GHL id (crm_*.external_source = 'ghl', external_id), migration 052_crm_ghl.sql. Idempotent: a
// second run inserts nothing and only refreshes rows whose GHL data changed.
import { config } from '../config.js';
import { q, one, getPool } from '../db.js';
import { recordRun } from './import-runs.js'; // KW Wave 2 F8

const BASE = 'https://services.leadconnectorhq.com';
const VERSION = '2021-07-28';
// LeadConnector sits behind Cloudflare; a browser UA (same as src/integrations/ghl.js) avoids bot blocks.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const PAGE = 100;
const MAX_PAGES = 500; // 50,000 opportunities per pipeline: a runaway-pagination guard, not a business limit
export const SOURCE = 'ghl';

export const DEFAULT_DOMAIN = 'acmeroofing.example';
// Main-location pipelines are routed to a brand by name. First match wins; no match -> DEFAULT_DOMAIN.
export const BRAND_RULES = [
  { domain: 'acmeproperty.example', rx: /realt|real estate|buyer|seller|listing|home search|showing|closing|mls/i },
  { domain: 'acmeroofing.example', rx: /roof|crr|storm|hail|gutter|siding|insurance claim/i },
];

/** Configured GHL locations (no secret values leave this function except to ghlGet). */
export function ghlSources(cfg = config.ghl) {
  const out = [];
  if (cfg.pitRealty && cfg.locationIdRealty) out.push({ name: 'realty', token: cfg.pitRealty, locationId: cfg.locationIdRealty, domain: 'acmeproperty.example' });
  if (cfg.pit && cfg.locationId) out.push({ name: 'main', token: cfg.pit, locationId: cfg.locationId, domain: null });
  // Legacy Services Group: everything goes to Acme Roofing. CRM tags are stored lowercase (store.js, depth.js
  // and the tag filter all lowercase), so the "WSG" tag is the row 'wsg' and a filter on "WSG" matches it.
  if (cfg.pitWsg && cfg.locationIdWsg) out.push({ name: 'wsg', token: cfg.pitWsg, locationId: cfg.locationIdWsg, domain: 'acmeroofing.example', tag: 'wsg' });
  return out;
}

export function domainForPipeline(source, pipelineName) {
  if (source.domain) return source.domain;
  for (const r of BRAND_RULES) if (r.rx.test(String(pipelineName || ''))) return r.domain;
  return DEFAULT_DOMAIN;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** GET only. Retries 429/5xx with backoff (Retry-After honoured). */
export async function ghlGet(source, path, { http = fetch, method = 'GET', retries = 5, wait = sleep } = {}) {
  if (method !== 'GET') throw new Error('GHL import is read-only: only GET is allowed');
  for (let attempt = 0; ; attempt++) {
    const res = await http(BASE + path, { method: 'GET', headers: { Authorization: `Bearer ${source.token}`, Version: VERSION, Accept: 'application/json', 'User-Agent': UA } });
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const ra = Number(res.headers?.get?.('retry-after'));
      await wait(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 1000 * 2 ** attempt);
      continue;
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`GHL ${res.status} on ${path.split('?')[0]}: ${String(json.message || '').slice(0, 160)}`), { status: res.status });
    return json;
  }
}

const str = (v, max) => String(v ?? '').trim().slice(0, max);
const emailOf = (v) => { const e = str(v, 254).toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null; };
const dateOf = (v) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };
const STATUSES = new Set(['open', 'won', 'lost', 'abandoned']);
function contactName(c) {
  const full = str(c.contactName || c.name || [c.firstName, c.lastName].filter(Boolean).join(' '), 160);
  return full || str(c.companyName, 160) || str(c.email, 160) || str(c.phone, 160) || '(no name in GoHighLevel)';
}
const MAX_EXTRA = 20;
// GHL returns additional emails/phones as strings or as objects ({ email }, { phone }, { value }); both are accepted.
const listOf = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const pick = (x, keys) => (x && typeof x === 'object' ? keys.map((k) => x[k]).find((y) => y != null && y !== '') : x);
const phoneKey = (p) => String(p).replace(/[^\d+]/g, '');
function extraEmails(c, primary) {
  const out = [];
  for (const x of [...listOf(c.additionalEmails), ...listOf(c.emails)]) {
    const e = emailOf(pick(x, ['email', 'value', 'address']));
    if (e && e !== primary && !out.includes(e)) out.push(e);
  }
  return out.slice(0, MAX_EXTRA);
}
function extraPhones(c, primary) {
  const out = []; const seen = new Set(primary ? [phoneKey(primary)] : []);
  for (const x of [...listOf(c.additionalPhones), ...listOf(c.phones)]) {
    const p = str(pick(x, ['phone', 'number', 'value']), 40);
    if (p && phoneKey(p) && !seen.has(phoneKey(p))) { seen.add(phoneKey(p)); out.push(p); }
  }
  return out.slice(0, MAX_EXTRA);
}
export function normContact(c) {
  const email = emailOf(c.email); const phone = str(c.phone, 40);
  return {
    id: String(c.id), name: contactName(c), hasName: !!str(c.contactName || c.name || c.firstName || c.lastName || c.companyName, 160), email, phone, company: str(c.companyName, 160),
    extraEmails: extraEmails(c, email), extraPhones: extraPhones(c, phone), leadSource: str(c.source, 120),
    tags: [...new Set((Array.isArray(c.tags) ? c.tags : []).map((t) => String(t).trim().toLowerCase().slice(0, 50)).filter(Boolean))],
    updatedAt: dateOf(c.dateUpdated || c.updatedAt), createdAt: dateOf(c.dateAdded || c.createdAt),
  };
}
const NO_NAME = '(no name in GoHighLevel)';
/** Two reads of one GHL contact (a deal's embedded copy and the full record): keep every non-empty value. */
export function mergeContact(a, b) {
  if (!a) return b;
  if (!b) return a;
  const email = b.email || a.email; const phone = b.phone || a.phone;
  return {
    id: a.id, name: b.hasName || (!a.hasName && b.name !== NO_NAME) ? b.name : a.name, hasName: a.hasName || b.hasName, email, phone, company: b.company || a.company,
    extraEmails: [...new Set([...a.extraEmails, ...b.extraEmails, a.email, b.email].filter((e) => e && e !== email))].slice(0, MAX_EXTRA),
    extraPhones: [...new Map([...a.extraPhones, ...b.extraPhones, a.phone, b.phone].filter((p) => p && phoneKey(p) !== phoneKey(phone)).map((p) => [phoneKey(p), p])).values()].slice(0, MAX_EXTRA),
    leadSource: b.leadSource || a.leadSource, tags: [...new Set([...a.tags, ...b.tags])],
    updatedAt: b.updatedAt || a.updatedAt, createdAt: b.createdAt || a.createdAt,
  };
}

/** Reads one location: { pipelines[], opportunities[], contacts: Map(id -> contact), unlinked[], gets }.
 * allContacts: also page through every contact of the location (GET /contacts/), not only deal contacts. */
export async function fetchLocation(source, { http = fetch, wait = sleep, log = () => {}, allContacts = false } = {}) {
  let gets = 0;
  const get = (path) => { gets++; return ghlGet(source, path, { http, wait }); };
  const loc = encodeURIComponent(source.locationId);
  const pj = await get(`/opportunities/pipelines?locationId=${loc}`);
  const pipelines = (pj.pipelines || []).map((p) => ({ id: String(p.id), name: str(p.name, 80) || 'Pipeline', stages: (p.stages || []).map((s, i) => ({ id: String(s.id), name: str(s.name, 80) || `Stage ${i + 1}`, position: Number.isFinite(Number(s.position)) ? Number(s.position) : i })) }));
  const opportunities = new Map();
  const contacts = new Map();
  for (const p of pipelines) {
    let cursor = null;
    let seen = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const qs = new URLSearchParams({ location_id: source.locationId, pipeline_id: p.id, status: 'all', limit: String(PAGE) });
      if (cursor) { qs.set('startAfter', cursor.startAfter); qs.set('startAfterId', cursor.startAfterId); } else qs.set('page', String(page));
      const oj = await get(`/opportunities/search?${qs}`);
      const list = oj.opportunities || [];
      const before = opportunities.size;
      for (const o of list) {
        const status = STATUSES.has(String(o.status || '').toLowerCase()) ? String(o.status).toLowerCase() : 'open';
        opportunities.set(String(o.id), {
          id: String(o.id), pipelineId: p.id, stageId: String(o.pipelineStageId || ''), title: str(o.name, 160) || '(untitled deal)', status,
          amountCents: Math.max(0, Math.round(Number(o.monetaryValue || 0) * 100)) || 0, contactId: o.contactId ? String(o.contactId) : (o.contact?.id ? String(o.contact.id) : null),
          createdAt: dateOf(o.createdAt), updatedAt: dateOf(o.updatedAt || o.lastStatusChangeAt),
        });
        if (o.contact?.id) contacts.set(String(o.contact.id), mergeContact(contacts.get(String(o.contact.id)), normContact({ ...o.contact, id: o.contact.id })));
      }
      const meta = oj.meta || {};
      seen += list.length;
      if (list.length < PAGE || opportunities.size === before) break; // last page, or a page with nothing new
      if (meta.total != null && seen >= Number(meta.total)) break;
      cursor = meta.startAfterId && meta.startAfter != null ? { startAfter: String(meta.startAfter), startAfterId: String(meta.startAfterId) } : null;
      if (!cursor && meta.nextPage == null && meta.nextPageUrl == null) break;
    }
    log(`ghl ${source.name}: pipeline ${p.id} read`);
  }
  // Linked contacts the search did not embed (or embedded without any identity): one GET each.
  for (const o of opportunities.values()) {
    if (!o.contactId) continue;
    const c = contacts.get(o.contactId);
    if (c && (c.email || c.phone || c.name !== NO_NAME)) continue;
    try {
      const cj = await get(`/contacts/${encodeURIComponent(o.contactId)}`);
      if (cj.contact) contacts.set(o.contactId, mergeContact(c, normContact({ ...cj.contact, id: o.contactId })));
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  const unlinked = [];
  const contactList = { listed: 0, total: null, pages: 0, truncated: false };
  if (allContacts) {
    // Every contact of the location, by cursor (GET /contacts/ with startAfter + startAfterId, 100 per page). This
    // is the full record (all emails, phones, tags, source), so it is merged over the copy a deal embedded.
    const linked = new Set([...opportunities.values()].map((o) => o.contactId).filter(Boolean));
    const unlinkedSet = new Set();
    const listedIds = new Set();
    let after = null;
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) { contactList.truncated = true; break; }
      const qs = new URLSearchParams({ locationId: source.locationId, limit: String(PAGE) });
      if (after) { qs.set('startAfter', after.startAfter); qs.set('startAfterId', after.startAfterId); }
      const cj = await get(`/contacts/?${qs}`);
      contactList.pages++;
      const list = cj.contacts || [];
      const before = listedIds.size;
      for (const c of list) {
        if (!c?.id) continue;
        const n = normContact(c);
        listedIds.add(n.id);
        contacts.set(n.id, mergeContact(contacts.get(n.id), n));
        if (!linked.has(n.id) && !unlinkedSet.has(n.id)) { unlinkedSet.add(n.id); unlinked.push(n.id); }
      }
      const m = cj.meta || {};
      if (m.total != null) contactList.total = Number(m.total);
      if (!list.length || listedIds.size === before) break; // empty page, or a page with nothing new (cursor stuck)
      if (contactList.total != null && listedIds.size >= contactList.total) break;
      if (!m.startAfterId) break;
      after = { startAfter: String(m.startAfter ?? ''), startAfterId: String(m.startAfterId) };
    }
    contactList.listed = listedIds.size;
  }
  // A source tag (wsg) marks every contact read from that location, deal-linked or not, so it can be filtered.
  if (source.tag) for (const c of contacts.values()) if (!c.tags.includes(source.tag)) c.tags.push(source.tag);
  return { pipelines, opportunities: [...opportunities.values()], contacts, unlinked, contactList, gets };
}

// ---------- workflows (read-only shells) ----------
// GET /workflows/?locationId= (Version 2021-07-28, scope workflows.readonly) returns only
// { id, name, status, version, createdAt, updatedAt, locationId } per workflow: no trigger, no steps, no pagination.
// Verified 2026-10-03 against marketplace.gohighlevel.com/docs/ghl/workflows/get-workflow and the official OpenAPI
// spec (github.com/GoHighLevel/highlevel-api-docs, apps/workflows.json).
export const WORKFLOW_NOTE = 'Imported from GoHighLevel. Steps not available from GHL API — rebuild here. Imported as a draft: it cannot run or send anything until its trigger and steps are rebuilt and it is published.';
export const WORKFLOW_FOLDER = 'GoHighLevel import';
export async function fetchWorkflows(source, { http = fetch, wait = sleep } = {}) {
  try {
    const j = await ghlGet(source, `/workflows/?locationId=${encodeURIComponent(source.locationId)}`, { http, wait });
    const seen = new Set();
    const workflows = [];
    for (const w of j.workflows || []) {
      if (!w?.id || seen.has(String(w.id))) continue;
      seen.add(String(w.id));
      workflows.push({ id: str(w.id, 64), name: str(w.name, 120) || '(unnamed GoHighLevel workflow)', status: str(w.status, 16).toLowerCase() || 'unknown', version: Number.isFinite(Number(w.version)) ? Math.trunc(Number(w.version)) : null, updatedAt: dateOf(w.updatedAt), createdAt: dateOf(w.createdAt) });
    }
    return { workflows, error: null, gets: 1 };
  } catch (e) {
    // A token without workflows.readonly answers 401/403 (any HTTP error, after the 429/5xx retries): the contact and
    // deal import still runs and the reason is reported. A network failure still fails the job.
    if (e.status) return { workflows: [], error: e.message.slice(0, 200), gets: 1 };
    throw e;
  }
}

/** Counts only (safe to print: no names, emails or phones). */
export function summarize(source, data) {
  const byStatus = { open: 0, won: 0, lost: 0, abandoned: 0 };
  let valueCents = 0; let openValueCents = 0;
  const byDomain = {};
  const pipelineDomain = new Map(data.pipelines.map((p) => [p.id, domainForPipeline(source, p.name)]));
  for (const o of data.opportunities) {
    byStatus[o.status]++;
    valueCents += o.amountCents;
    if (o.status === 'open') openValueCents += o.amountCents;
    const d = pipelineDomain.get(o.pipelineId) || DEFAULT_DOMAIN;
    byDomain[d] = (byDomain[d] || 0) + 1;
  }
  const linked = new Set(data.opportunities.map((o) => o.contactId).filter(Boolean));
  return {
    location: source.name,
    pipelines: data.pipelines.map((p) => ({ name: p.name, stages: p.stages.length, project: pipelineDomain.get(p.id), deals: data.opportunities.filter((o) => o.pipelineId === p.id).length })),
    stages: data.pipelines.reduce((n, p) => n + p.stages.length, 0),
    deals: data.opportunities.length, byStatus, dealsByProject: byDomain,
    contacts: linked.size, contactsWithoutDeal: (data.unlinked || []).length, contactsWithoutDetails: [...linked].filter((id) => !data.contacts.has(id)).length,
    contactsTotal: data.contacts.size, contactsListed: data.contactList?.listed ?? null, contactsReportedByGhl: data.contactList?.total ?? null, contactsTruncated: !!data.contactList?.truncated,
    contactsWithEmail: [...data.contacts.values()].filter((c) => c.email).length, contactsWithPhone: [...data.contacts.values()].filter((c) => c.phone).length,
    contactsWithExtraEmails: [...data.contacts.values()].filter((c) => c.extraEmails.length).length, contactsWithExtraPhones: [...data.contacts.values()].filter((c) => c.extraPhones.length).length,
    contactsWithSource: [...data.contacts.values()].filter((c) => c.leadSource).length,
    workflows: data.workflows ? data.workflows.length : null, workflowsByStatus: data.workflows ? data.workflows.reduce((m, w) => ({ ...m, [w.status]: (m[w.status] || 0) + 1 }), {}) : null, workflowsError: data.workflowsError || null,
    totalValue: Math.round(valueCents) / 100, openValue: Math.round(openValueCents) / 100, ghlGets: data.gets,
  };
}

// ---------- DB upsert ----------
async function withTx(fn) {
  const conn = await getPool().getConnection();
  const db = {
    get: async (sql, p = []) => (await conn.query(sql, p))[0][0] || null,
    all: async (sql, p = []) => (await conn.query(sql, p))[0],
    run: async (sql, p = []) => (await conn.query(sql, p))[0],
  };
  try { await conn.beginTransaction(); const out = await fn(db); await conn.commit(); return out; }
  catch (e) { await conn.rollback().catch(() => {}); throw e; }
  finally { conn.release(); }
}
const same = (a, b) => (a instanceof Date ? a.getTime() : a ?? null) === (b instanceof Date ? b.getTime() : b ?? null);

const jsonList = (a) => (a && a.length ? JSON.stringify(a) : null);
async function upsertContact(db, scope, c, n) {
  const row = await db.get('SELECT * FROM crm_contacts WHERE project_id=? AND external_source=? AND external_id=?', [scope.projectId, SOURCE, c.id]);
  // An email that cannot be the primary one here (another contact in this project already has it; email is unique per
  // project) is kept in extra_emails, so no address GHL holds is dropped.
  const extrasWith = (spill) => jsonList([...new Set([...c.extraEmails, ...(spill ? [spill] : [])])].slice(0, MAX_EXTRA + 1));
  const phones = jsonList(c.extraPhones);
  if (row) {
    let email = c.email;
    let spill = null;
    if (email && email !== row.email && await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND email=? AND id<>?', [scope.projectId, email, row.id])) { spill = email; email = row.email; n.emailConflicts++; }
    const extras = extrasWith(spill && spill !== email ? spill : null);
    if (row.name === c.name && row.email === email && row.phone === c.phone && row.company === c.company
      && (row.extra_emails ?? null) === extras && (row.extra_phones ?? null) === phones && (row.external_lead_source || '') === c.leadSource) { n.contacts.unchanged++; }
    else {
      await db.run('UPDATE crm_contacts SET name=?, email=?, phone=?, company=?, extra_emails=?, extra_phones=?, external_lead_source=?, external_updated_at=?, revision=revision+1 WHERE id=?',
        [c.name, email, c.phone, c.company, extras, phones, c.leadSource, c.updatedAt, row.id]);
      n.contacts.updated++;
    }
    await syncTags(db, scope, row.id, c.tags);
    return row.id;
  }
  // A contact already in the native CRM with the same email (a lead form, a CSV import) is linked, not duplicated.
  const byEmail = c.email ? await db.get('SELECT * FROM crm_contacts WHERE project_id=? AND email=?', [scope.projectId, c.email]) : null;
  if (byEmail && !byEmail.external_id) {
    await db.run('UPDATE crm_contacts SET external_source=?, external_id=?, external_updated_at=?, extra_emails=COALESCE(extra_emails, ?), extra_phones=COALESCE(extra_phones, ?), external_lead_source=? WHERE id=?',
      [SOURCE, c.id, c.updatedAt, extrasWith(null), phones, c.leadSource, byEmail.id]);
    n.contacts.linked++;
    await syncTags(db, scope, byEmail.id, c.tags);
    return byEmail.id;
  }
  // Two GHL contacts sharing one email: the second keeps it as an extra email, not as its primary (unique per project).
  let email = c.email;
  let spill = null;
  if (byEmail) { spill = email; email = null; n.emailConflicts++; }
  const r = await db.run('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company, source, extra_emails, extra_phones, external_lead_source, external_source, external_id, external_updated_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,COALESCE(?, CURRENT_TIMESTAMP(3)))',
    [scope.workspaceId, scope.projectId, c.name, email, c.phone, c.company, 'ghl', extrasWith(spill), phones, c.leadSource, SOURCE, c.id, c.updatedAt, c.createdAt]);
  n.contacts.inserted++;
  await syncTags(db, scope, r.insertId, c.tags);
  return r.insertId;
}
async function syncTags(db, scope, contactId, tags) {
  for (const t of tags) await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, contactId, t]);
}

async function upsertPipeline(db, scope, p, n) {
  let row = await db.get('SELECT * FROM crm_pipelines WHERE project_id=? AND external_source=? AND external_id=?', [scope.projectId, SOURCE, p.id]);
  if (!row) {
    const r = await db.run('INSERT INTO crm_pipelines (workspace_id, project_id, name, external_source, external_id) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, p.name, SOURCE, p.id]);
    row = { id: r.insertId }; n.pipelines.inserted++;
  } else if (row.name !== p.name) { await db.run('UPDATE crm_pipelines SET name=? WHERE id=?', [p.name, row.id]); n.pipelines.updated++; }
  else n.pipelines.unchanged++;
  const stages = new Map();
  for (const s of p.stages) {
    const sr = await db.get('SELECT * FROM crm_stages WHERE pipeline_id=? AND external_source=? AND external_id=?', [row.id, SOURCE, s.id]);
    if (!sr) {
      const r = await db.run('INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind, external_source, external_id) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, row.id, s.name, s.position, 'open', SOURCE, s.id]);
      stages.set(s.id, r.insertId); n.stages.inserted++;
    } else {
      if (sr.name !== s.name || Number(sr.position) !== s.position) { await db.run('UPDATE crm_stages SET name=?, position=? WHERE id=?', [s.name, s.position, sr.id]); n.stages.updated++; }
      else n.stages.unchanged++;
      stages.set(s.id, sr.id);
    }
  }
  return { pipelineId: row.id, stages };
}
async function fallbackStage(db, scope, pipe, n) {
  // A deal whose GHL stage no longer exists in the pipeline definition lands in a visible holding stage.
  const ext = '__unknown_stage__';
  const sr = await db.get('SELECT id FROM crm_stages WHERE pipeline_id=? AND external_source=? AND external_id=?', [pipe.pipelineId, SOURCE, ext]);
  if (sr) return sr.id;
  const r = await db.run('INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind, external_source, external_id) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, pipe.pipelineId, 'Unknown GHL stage', 999, 'open', SOURCE, ext]);
  n.stages.inserted++;
  return r.insertId;
}

async function upsertOpportunity(db, scope, o, stageId, contactId, n) {
  const row = await db.get('SELECT * FROM crm_opportunities WHERE project_id=? AND external_source=? AND external_id=?', [scope.projectId, SOURCE, o.id]);
  if (!row) {
    await db.run('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status, external_source, external_id, external_updated_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,COALESCE(?, CURRENT_TIMESTAMP(3)))',
      [scope.workspaceId, scope.projectId, contactId, stageId, o.title, o.amountCents, o.status, SOURCE, o.id, o.updatedAt, o.createdAt]);
    n.deals.inserted++;
    return;
  }
  if (row.title === o.title && Number(row.amount_cents) === o.amountCents && row.status === o.status && Number(row.stage_id) === stageId && Number(row.contact_id) === contactId) { n.deals.unchanged++; return; }
  // repair-09: an imported deal that is closed carries GHL's update time as its closing date (the nearest stamp we have).
  await db.run(`UPDATE crm_opportunities SET title=?, amount_cents=?, closed_at=CASE WHEN ?='open' THEN NULL WHEN status=? THEN closed_at ELSE COALESCE(?, CURRENT_TIMESTAMP(3)) END, closed_at_source=CASE WHEN ?='open' THEN NULL WHEN status=? THEN closed_at_source ELSE 'import' END, status=?, stage_id=?, contact_id=?, external_updated_at=? WHERE id=?`, [o.title, o.amountCents, o.status, o.status, o.updatedAt, o.status, o.status, o.status, stageId, contactId, o.updatedAt, row.id]);
  n.deals.updated++;
}

const counter = () => ({ inserted: 0, updated: 0, unchanged: 0, linked: 0 });

/**
 * Writes one fetched location into the CRM of the workspace that owns the target projects.
 * Returns per-project counts. Projects are looked up by domain in that workspace; a missing project is
 * reported (skipped), never created.
 */
export async function importLocation({ workspaceId, actorId = null, source, data, log = () => {} }) {
  const projects = new Map((await q('SELECT id, domain FROM projects WHERE workspace_id=?', [workspaceId])).map((p) => [p.domain, p.id]));
  const out = { location: source.name, projects: {}, skipped: [] };
  const byPipeline = new Map();
  for (const o of data.opportunities) { if (!byPipeline.has(o.pipelineId)) byPipeline.set(o.pipelineId, []); byPipeline.get(o.pipelineId).push(o); }
  for (const p of data.pipelines) {
    const domain = domainForPipeline(source, p.name);
    const projectId = projects.get(domain);
    if (!projectId) { out.skipped.push({ pipeline: p.name, project: domain, reason: 'no such project in this workspace' }); continue; }
    const scope = { workspaceId, projectId };
    const n = out.projects[domain] || (out.projects[domain] = { pipelines: counter(), stages: counter(), deals: counter(), contacts: counter(), emailConflicts: 0, dealsWithoutContact: 0 });
    const deals = byPipeline.get(p.id) || [];
    // One transaction per pipeline (and per chunk of its deals) keeps locks short on shared hosting.
    const pipe = await withTx((db) => upsertPipeline(db, scope, p, n));
    for (let i = 0; i < deals.length; i += 200) {
      await withTx(async (db) => {
        for (const o of deals.slice(i, i + 200)) {
          const c = o.contactId ? data.contacts.get(o.contactId) : null;
          if (!c) { n.dealsWithoutContact++; continue; } // crm_opportunities.contact_id is required
          const contactId = await upsertContact(db, scope, c, n);
          const stageId = pipe.stages.get(o.stageId) || await fallbackStage(db, scope, pipe, n);
          await upsertOpportunity(db, scope, o, stageId, contactId, n);
        }
      });
    }
    log(`ghl ${source.name}: pipeline -> ${domain} done`);
  }
  if (data.unlinked?.length) {
    const domain = source.domain || DEFAULT_DOMAIN;
    const projectId = projects.get(domain);
    if (!projectId) out.skipped.push({ contacts: data.unlinked.length, project: domain, reason: 'no such project in this workspace' });
    else {
      const scope = { workspaceId, projectId };
      const n = out.projects[domain] || (out.projects[domain] = { pipelines: counter(), stages: counter(), deals: counter(), contacts: counter(), emailConflicts: 0, dealsWithoutContact: 0 });
      for (let i = 0; i < data.unlinked.length; i += 200) {
        await withTx(async (db) => { for (const id of data.unlinked.slice(i, i + 200)) await upsertContact(db, scope, data.contacts.get(id), n); });
      }
    }
  }
  for (const [domain, n] of Object.entries(out.projects)) {
    const projectId = projects.get(domain);
    await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)',
      [workspaceId, projectId, actorId, 'ghl.import', null, `GoHighLevel ${source.name}: deals +${n.deals.inserted} new, ${n.deals.updated} updated; contacts +${n.contacts.inserted} new, ${n.contacts.linked} linked, ${n.contacts.updated} updated`.slice(0, 500)]);
    // KW Wave 2 F8: the GHL import used to leave no history row anywhere; record one run per project it wrote to.
    await recordRun({ workspaceId, projectId, userId: actorId }, { source: 'ghl', file_name: source.name, rows_in: (n.contacts.inserted || 0) + (n.contacts.linked || 0) + (n.contacts.updated || 0), created: n.contacts.inserted || 0, updated: (n.contacts.updated || 0) + (n.contacts.linked || 0), skipped: n.dealsWithoutContact || 0, failed: 0 });
  }
  return out;
}

/**
 * Imports GHL workflows as draft shells into crm_workflows (upsert by GHL id). Never sets a published version, a
 * trigger or steps, and never changes the RankHub status of a row that already exists (someone may have rebuilt and
 * published it here). The RankHub name follows a GHL rename only while nobody renamed it here.
 * Main-location workflows are routed to a project by name with the same rules as pipelines; realty and wsg workflows
 * go to their source's fixed project (wsg -> acmeroofing.example).
 */
export async function importWorkflows({ workspaceId, actorId = null, source, workflows }) {
  const projects = new Map((await q('SELECT id, domain FROM projects WHERE workspace_id=?', [workspaceId])).map((p) => [p.domain, p.id]));
  const out = { location: source.name, projects: {}, skipped: [] };
  const empty = JSON.stringify({ trigger: { type: '', filters: {} }, steps: [] });
  const byDomain = new Map();
  for (const w of workflows) {
    const d = domainForPipeline(source, w.name);
    if (!byDomain.has(d)) byDomain.set(d, []);
    byDomain.get(d).push(w);
  }
  for (const [domain, list] of byDomain) {
    const projectId = projects.get(domain);
    if (!projectId) { out.skipped.push({ workflows: list.length, project: domain, reason: 'no such project in this workspace' }); continue; }
    const n = out.projects[domain] = { inserted: 0, updated: 0, unchanged: 0 };
    await withTx(async (db) => {
      for (const w of list) {
        const row = await db.get('SELECT * FROM crm_workflows WHERE project_id=? AND external_source=? AND external_id=?', [projectId, SOURCE, w.id]);
        if (!row) {
          await db.run(`INSERT INTO crm_workflows (workspace_id, project_id, name, folder, status, draft_definition, published_version_id, trigger_type, allow_reentry, created_by,
              external_source, external_id, external_name, external_status, external_version, external_updated_at, import_note) VALUES (?,?,?,?,'draft',?,NULL,'',0,?,?,?,?,?,?,?,?)`,
          [workspaceId, projectId, w.name, WORKFLOW_FOLDER, empty, actorId, SOURCE, w.id, w.name, w.status, w.version, w.updatedAt, WORKFLOW_NOTE]);
          n.inserted++;
          continue;
        }
        const name = row.name === row.external_name ? w.name : row.name;
        if (row.external_name === w.name && row.name === name && row.external_status === w.status && (row.external_version == null ? null : Number(row.external_version)) === w.version && same(row.external_updated_at, w.updatedAt)) { n.unchanged++; continue; }
        await db.run('UPDATE crm_workflows SET name=?, external_name=?, external_status=?, external_version=?, external_updated_at=? WHERE id=?', [name, w.name, w.status, w.version, w.updatedAt, row.id]);
        n.updated++;
      }
    });
    await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)',
      [workspaceId, projectId, actorId, 'ghl.import.workflows', null, `GoHighLevel ${source.name}: workflows +${n.inserted} new (drafts, steps to rebuild), ${n.updated} updated`.slice(0, 500)]);
  }
  return out;
}

/** Whole run over every configured location. dryRun: fetch and count only, write nothing.
 * workflows: also import the location's workflows as draft shells (default on). */
export async function runGhlImport({ workspaceId, actorId = null, dryRun = false, allContacts = false, workflows = true, sources = ghlSources(), http = fetch, wait = sleep, log = () => {} } = {}) {
  if (!sources.length) throw Object.assign(new Error('GoHighLevel is not configured (GHL_PIT + GHL_LOCATION_ID, GHL_PIT_REALTY + GHL_LOCATION_ID_REALTY and/or GHL_PIT_WSG + GHL_LOCATION_ID_WSG).'), { code: 'needs_credentials' });
  const report = { dryRun, allContacts, workflows, startedAt: new Date().toISOString(), locations: [] };
  for (const source of sources) {
    const data = await fetchLocation(source, { http, wait, log, allContacts });
    if (workflows) {
      const wf = await fetchWorkflows(source, { http, wait });
      data.workflows = wf.workflows; data.workflowsError = wf.error; data.gets += wf.gets;
    }
    const entry = { summary: summarize(source, data) };
    if (!dryRun) {
      entry.written = await importLocation({ workspaceId, actorId, source, data, log });
      if (workflows && data.workflows.length) entry.workflowsWritten = await importWorkflows({ workspaceId, actorId, source, workflows: data.workflows });
    }
    report.locations.push(entry);
  }
  report.finishedAt = new Date().toISOString();
  return report;
}

/** The workspace that owns the operator credentials: the owner's (internal plan). */
export async function operatorWorkspaceId() {
  const w = await one('SELECT id FROM workspaces WHERE plan = "internal" ORDER BY id LIMIT 1');
  return w?.id || null;
}
