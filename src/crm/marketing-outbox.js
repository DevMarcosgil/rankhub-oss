import { workspaceHold } from '../launch/workspace-delivery.js';
// Outbox for the workflow actions that reach a provider after the step commits (wave 2 lane 9): Google Analytics, Google
// Ads, Meta custom audiences, Meta Conversions API and Google Sheets. A step never makes a network call inside its
// transaction. It checks that the destination is switched on and has credentials (otherwise the step reports itself blocked
// and nothing is queued), inserts one crm_marketing_outbox row and queues a job; the job makes the call and records
// sent / failed / blocked on the row. Sheets lookups read the answer back the same way: the step waits for its row.
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { config } from '../config.js';
import * as mk from '../integrations/marketing.js';
import { sheetsClient } from '../integrations/sheets.js';

export const SEND_JOB = 'crm_marketing_send';

// action key -> where it goes, which switch gates it, which credentials it needs.
export const DESTINATIONS = {
  add_to_google_analytics: { provider: 'ga4', flag: 'CRM_ANALYTICS_ENABLED', on: () => config.crm?.analyticsEnabled, needs: mk.NEEDS.ga4 },
  add_to_google_adwords: { provider: 'google_ads', flag: 'CRM_GOOGLE_ADS_ENABLED', on: () => config.crm?.googleAdsEnabled, needs: mk.NEEDS.google_ads },
  add_to_custom_audience_facebook: { provider: 'meta_audience', flag: 'CRM_META_ENABLED', on: () => config.crm?.metaEnabled, needs: mk.NEEDS.meta_audience },
  remove_from_custom_audience_facebook: { provider: 'meta_audience', flag: 'CRM_META_ENABLED', on: () => config.crm?.metaEnabled, needs: mk.NEEDS.meta_audience },
  facebook_conversion_api: { provider: 'meta_capi', flag: 'CRM_META_ENABLED', on: () => config.crm?.metaEnabled, needs: mk.NEEDS.meta_capi },
  google_sheets: { provider: 'sheets', flag: 'CRM_SHEETS_ENABLED', on: () => config.crm?.sheetsEnabled, needs: 'a connected Google account (Traffic > Get Started > Connect Google)' },
  app_connector: { provider: 'apps', flag: 'CRM_APP_CONNECTORS', on: () => config.crm?.appConnectors === true, needs: 'a connected app (Automation > Admin > App connectors)' }, // Batch R4 D-A3-072..089
};
const controlByProvider = Object.freeze({
  ga4: 'crm_workflow_analytics', google_ads: 'crm_workflow_google_ads', meta_audience: 'crm_workflow_meta',
  meta_capi: 'crm_workflow_meta', sheets: 'crm_workflow_sheets', apps: 'crm_workflow_apps',
});

export function marketingHold(workspaceId, action, db = null) {
  return workspaceHold(workspaceId, controlByProvider[DESTINATIONS[action].provider], db);
}

// Why a step cannot send right now, or '' when it can. `have` = credentials present.
export function blockedWhy(action) {
  const d = DESTINATIONS[action];
  if (!d) return 'Unknown destination';
  if (!d.on()) return `${d.flag} is off`;
  if (d.provider !== 'sheets' && d.provider !== 'apps' && !mk.creds(d.provider)) return `no credentials yet (${d.needs})`; // apps: the step checks its own connection
  return '';
}

// Test seam: swap the http function and the Sheets client without touching the senders.
export const adapters = { http: (...a) => globalThis.fetch(...a), sheets: (workspaceId) => sheetsClient({ workspaceId }) };

// Inside the step's transaction. Returns the new row id.
export async function queue(db, scope, run, provider, action, payload) {
  const r = await db.run('INSERT INTO crm_marketing_outbox (workspace_id, project_id, run_id, contact_id, provider, action, payload) VALUES (?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, run?.id ?? null, run?.contact_id ?? null, provider, action, JSON.stringify(payload).slice(0, 60000)]);
  const id = r.insertId; const W = scope.workspaceId;
  db.after(() => enqueue(SEND_JOB, { key: `mk:${id}`, rowId: id }, { workspaceId: W, dedupe: true }));
  return id;
}

const colIndex = (letter) => { let n = 0; for (const ch of String(letter).toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
const colLetter = (i) => { let n = i + 1; let s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
export const SHEET_ID = /^[A-Za-z0-9_-]{20,100}$/;
export const COLUMN = /^[A-Za-z]{1,3}$/;

async function sendSheets(row, p) {
  if (!SHEET_ID.test(String(p.spreadsheet_id || ''))) throw new Error('The spreadsheet id is not valid');
  const tab = String(p.tab || '').slice(0, 100);
  if (!tab) throw new Error('Choose the sheet tab');
  const client = adapters.sheets(row.workspace_id);
  if (p.op === 'append') { await client.appendRow(p.spreadsheet_id, tab, p.values || []); return { sent: true }; }
  const col = COLUMN.test(String(p.match_column || '')) ? String(p.match_column).toUpperCase() : 'A';
  const range = `'${tab.replace(/'/g, "''")}'!${col}:${col}`;
  const cells = (await client.getRanges(p.spreadsheet_id, [range]))[range] || [];
  const at = cells.findIndex((v, i) => i > 0 && String(v).trim().toLowerCase() === String(p.match_value ?? '').trim().toLowerCase()); // row 1 is the header
  if (p.op === 'lookup') {
    if (at < 0) return { sent: true, result: { found: 'no', row_number: '', values: [] } };
    const rowRange = `'${tab.replace(/'/g, "''")}'!A${at + 1}:Z${at + 1}`;
    const vals = (await client.getRanges(p.spreadsheet_id, [rowRange]))[rowRange] || [];
    return { sent: true, result: { found: 'yes', row_number: at + 1, values: vals } };
  }
  if (p.op === 'update') {
    if (at < 0) return { sent: true, result: { found: 'no' }, note: 'No row matched, nothing updated' };
    await client.batchUpdate(p.spreadsheet_id, [{ range: `'${tab.replace(/'/g, "''")}'!A${at + 1}`, values: [p.values || []] }]);
    return { sent: true, result: { found: 'yes', row_number: at + 1 } };
  }
  // Batch R1 D-A3-065: the many-row operations (queued only while CRM_WORKFLOW_SHEETS_OPS is on)
  if (p.op === 'append_many') {
    const rows = Array.isArray(p.rows) ? p.rows.slice(0, 100) : [];
    if (!rows.length) throw new Error('No rows to append');
    await client.appendRows(p.spreadsheet_id, tab, rows);
    return { sent: true, result: { appended: rows.length } };
  }
  if (p.op === 'update_many') {
    const updates = Array.isArray(p.updates) ? p.updates.slice(0, 100) : [];
    const data = []; const missed = [];
    for (const u of updates) {
      const i = cells.findIndex((v, ix) => ix > 0 && String(v).trim().toLowerCase() === String(u.match_value ?? '').trim().toLowerCase());
      if (i < 0) { missed.push(String(u.match_value ?? '').slice(0, 60)); continue; }
      data.push({ range: `'${tab.replace(/'/g, "''")}'!A${i + 1}`, values: [u.values || []] });
    }
    if (data.length) await client.batchUpdate(p.spreadsheet_id, data);
    return { sent: true, result: { updated: data.length, missed }, note: missed.length ? `${missed.length} match value(s) not found` : '' };
  }
  if (p.op === 'lookup_many') {
    const wants = (Array.isArray(p.match_values) ? p.match_values : []).slice(0, 50).map((v) => String(v ?? '').trim().toLowerCase());
    const limit = Math.min(Math.max(Number(p.limit) || 10, 1), 50);
    const idx = [];
    cells.forEach((v, i) => { if (i > 0 && wants.includes(String(v).trim().toLowerCase()) && idx.length < limit) idx.push(i); });
    const rows = [];
    for (const i of idx) {
      const rr = `'${tab.replace(/'/g, "''")}'!A${i + 1}:Z${i + 1}`;
      rows.push((await client.getRanges(p.spreadsheet_id, [rr]))[rr] || []);
    }
    return { sent: true, result: { found_rows: idx.map((i) => i + 1), rows } };
  }
  if (p.op === 'delete_row') {
    let rowNum = Number(p.row_number) || 0;
    if (!rowNum) { if (at < 0) return { sent: true, result: { deleted: 0 }, note: 'No row matched, nothing deleted' }; rowNum = at + 1; }
    if (rowNum < 2) throw new Error('Row 1 is the header; it is never deleted');
    const props = await client.sheetProps(p.spreadsheet_id);
    const sheet = props.find((s) => s.title === tab);
    if (!sheet) throw new Error(`The tab ${tab} was not found`);
    await client.structure(p.spreadsheet_id, [{ deleteDimension: { range: { sheetId: sheet.sheetId, dimension: 'ROWS', startIndex: rowNum - 1, endIndex: rowNum } } }]);
    return { sent: true, result: { deleted: 1, row_number: rowNum } };
  }
  throw new Error('Choose append, update or lookup');
}

export async function sendOne(rowId, workspaceId) {
  const row = await one('SELECT * FROM crm_marketing_outbox WHERE id=? AND workspace_id=?', [rowId, workspaceId]);
  if (!row || row.status !== 'queued') return { skipped: true };
  let p; try { p = JSON.parse(row.payload || '{}'); } catch { p = {}; }
  let result = null; let status = 'sent'; let error = '';
  try {
    const d = DESTINATIONS[row.action];
    if (!d || row.provider !== d.provider) throw new Error('Unknown destination');
    const reason = d.on() ? await marketingHold(row.workspace_id, row.action) : `${d.flag} is off`;
    if (reason) { status = 'blocked'; error = reason; }
    else if (row.provider === 'ga4') await mk.sendGa4(p.body, { http: adapters.http });
    else if (row.provider === 'meta_capi') await mk.sendMetaCapi(p.body, { http: adapters.http });
    else if (row.provider === 'meta_audience') await mk.changeMetaAudience(p.audience_id, p.op, p.body, { http: adapters.http });
    else if (row.provider === 'google_ads') await mk.sendGoogleAds(p.body, { http: adapters.http });
    else if (row.provider === 'sheets') { const r = await sendSheets(row, p); result = r.result || null; error = r.note || ''; }
    else if (row.provider === 'apps') { const r = await (await import('./app-connectors-r4.js')).sendAppRow(row, p); result = r.result || null; } // Batch R4: the connection's secret is read here, never stored in the row
    else throw new Error('Unknown provider');
  } catch (e) {
    status = /not connected|no credentials/i.test(String(e.message)) ? 'blocked' : 'failed';
    error = String(e.message || e).slice(0, 480);
  }
  if (result) p.result = result;
  await q('UPDATE crm_marketing_outbox SET status=?, error=?, payload=?, sent_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND status=\'queued\'', [status, error, JSON.stringify(p).slice(0, 60000), row.id, row.workspace_id]);
  return { status, error };
}
registerJob(SEND_JOB, async (job) => ({ done: true, result: await sendOne(Number(job.payload.rowId), job.workspace_id) }));

export { colIndex, colLetter };
