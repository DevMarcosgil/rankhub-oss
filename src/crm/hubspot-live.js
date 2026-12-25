// src/crm/hubspot-live.js — Batch R2 D-A1-159: the live HubSpot connection the file importer always lacked.
// A private-app token is sealed at rest (never returned), contacts and deals are pulled through HubSpot's CRM API
// (paged, capped at the importer's own row limit), shaped into the exact CSV a HubSpot export would produce, and run
// through the W1.4 import pipeline (preview + apply, mode create_update) — so dedupe, error reports and history are
// the importer's, not a second copy. Behind CRM_HUBSPOT_LIVE; the HTTP client is injectable for tests.
import { q, one } from '../db.js';
import { tx, fail, activity } from './store.js';
import { seal, unseal } from '../vault.js';
import { config } from '../config.js';
import { previewImport, applyImport, MAX_ROWS } from './import-w14.js';

const API = 'https://api.hubapi.com';
const binding = (workspaceId) => `crm_hubspot_connection:${workspaceId}`;
export const hubspotOn = () => !!config.crm?.hubspotLive;
function needOn() { if (!hubspotOn()) fail(403, 'HubSpot live import is off on this server (CRM_HUBSPOT_LIVE is not set)'); }

let httpImpl = null;
export function setHubspotHttp(fn) { httpImpl = fn; }
const http = () => httpImpl || ((url, opts) => fetch(url, opts));

async function api(token, path) {
  const res = await http()(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) fail(res.status === 401 ? 401 : 400, `HubSpot said: ${String(j.message || res.status).slice(0, 200)}`);
  return j;
}
function tokenOf(row) { try { return unseal(JSON.parse(row.secret), binding(row.workspace_id))?.api_token || ''; } catch { return ''; } }

export async function connectHubspot(scope, input, { http: h } = {}) {
  needOn();
  const token = String(input.api_token || '').trim();
  if (token.length < 20 || token.length > 300 || /\s/.test(token)) fail(400, 'Paste the private-app token from HubSpot (Settings > Integrations > Private apps)');
  if (h) httpImpl = h;
  await api(token, '/crm/v3/objects/contacts?limit=1'); // proves the token before anything is saved
  const label = String(input.portal_label || '').replace(/\s+/g, ' ').trim().slice(0, 190);
  await q(`INSERT INTO crm_hubspot_connections (workspace_id, project_id, portal_label, secret, status, last_error, updated_by) VALUES (?,?,?,?, 'ok', '', ?)
    ON DUPLICATE KEY UPDATE portal_label=VALUES(portal_label), secret=VALUES(secret), status='ok', last_error='', updated_by=VALUES(updated_by)`,
    [scope.workspaceId, scope.projectId, label, JSON.stringify(seal({ api_token: token }, binding(scope.workspaceId))), scope.userId ?? null]);
  return { connected: true, portal_label: label };
}

export async function disconnectHubspot(scope) {
  needOn();
  await q('DELETE FROM crm_hubspot_connections WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return { connected: false };
}

export async function hubspotStatus(scope) {
  const row = await one('SELECT portal_label, status, last_error, last_run_json, updated_at FROM crm_hubspot_connections WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (!row) return { connected: false, on: hubspotOn() };
  let lastRun = null; try { lastRun = row.last_run_json ? JSON.parse(row.last_run_json) : null; } catch { lastRun = null; }
  return { connected: true, on: hubspotOn(), portal_label: row.portal_label, status: row.status, last_error: row.last_error, last_run: lastRun, updated_at: row.updated_at };
}

const cell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const csvOf = (headers, rows) => [headers.join(','), ...rows.map((r) => headers.map((h) => cell(r[h])).join(','))].join('\n');

async function pullAll(token, object, properties) {
  const out = []; let after = '';
  while (out.length < MAX_ROWS) {
    const j = await api(token, `/crm/v3/objects/${object}?limit=100&properties=${properties.join(',')}${object === 'deals' ? '&associations=contacts' : ''}${after ? `&after=${encodeURIComponent(after)}` : ''}`);
    for (const r of j.results || []) out.push(r);
    after = j.paging?.next?.after || '';
    if (!after) break;
  }
  return out.slice(0, MAX_ROWS);
}

/** One pull: contacts first (deals match their contact by the email the pull already has), then deals. Returns the importer's own counts. */
export async function pullHubspot(scope, { http: h } = {}) {
  needOn();
  if (h) httpImpl = h;
  const row = await one('SELECT * FROM crm_hubspot_connections WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Connect HubSpot first');
  const token = tokenOf(row);
  if (!token) fail(400, 'The saved HubSpot token could not be read; connect again');
  try {
    const contacts = await pullAll(token, 'contacts', ['firstname', 'lastname', 'email', 'phone', 'company', 'address', 'city', 'state', 'zip', 'country']);
    const emailById = new Map(contacts.map((c) => [String(c.id), String(c.properties?.email || '')]));
    const contactCsv = csvOf(['First Name', 'Last Name', 'Email', 'Phone Number', 'Company Name', 'Address', 'City', 'State', 'ZIP Code', 'Country'],
      contacts.map((c) => { const p = c.properties || {}; return { 'First Name': p.firstname || '', 'Last Name': p.lastname || '', Email: p.email || '', 'Phone Number': p.phone || '', 'Company Name': p.company || '', Address: p.address || '', City: p.city || '', State: p.state || '', 'ZIP Code': p.zip || '', Country: p.country || '' }; }));
    const cPrev = await previewImport(scope, { csv: contactCsv, source: 'hubspot', kind: 'contacts', mode: 'create_update', filename: 'HubSpot live pull (contacts)' });
    const cRes = await applyImport(scope, { batch_id: cPrev.id, confirm: true });
    const deals = await pullAll(token, 'deals', ['dealname', 'amount', 'dealstage', 'pipeline', 'closedate']);
    let dRes = null;
    if (deals.length) {
      const dealCsv = csvOf(['Deal Name', 'Amount', 'Deal Stage', 'Pipeline', 'Close Date', 'Email'],
        deals.map((d) => { const p = d.properties || {}; const cid = d.associations?.contacts?.results?.[0]?.id; return { 'Deal Name': p.dealname || '', Amount: p.amount || '', 'Deal Stage': p.dealstage || '', Pipeline: p.pipeline || '', 'Close Date': p.closedate ? String(p.closedate).slice(0, 10) : '', Email: cid ? emailById.get(String(cid)) || '' : '' }; }));
      const dPrev = await previewImport(scope, { csv: dealCsv, source: 'hubspot', kind: 'deals', mode: 'create_update', filename: 'HubSpot live pull (deals)' });
      dRes = await applyImport(scope, { batch_id: dPrev.id, confirm: true });
    }
    const run = { at: new Date().toISOString(), contacts_pulled: contacts.length, deals_pulled: deals.length, contacts: cRes, deals: dRes };
    await q("UPDATE crm_hubspot_connections SET status='ok', last_error='', last_run_json=? WHERE workspace_id=? AND project_id=?", [JSON.stringify(run), scope.workspaceId, scope.projectId]);
    await tx(async (db) => activity(db, scope, 'hubspot.pulled', row.id, `${contacts.length} contacts, ${deals.length} deals`));
    return run;
  } catch (e) {
    if (e.crm) await q("UPDATE crm_hubspot_connections SET status='error', last_error=? WHERE workspace_id=? AND project_id=?", [String(e.message).slice(0, 300), scope.workspaceId, scope.projectId]).catch(() => {});
    throw e;
  }
}
