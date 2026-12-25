// Realty Books sync primitives. The runtime service is kept separate from the Roofing Jobs connector so its 21-tab
// schema, modes, locks and row links cannot alter a Roofing workspace's existing sync.
import crypto from 'node:crypto';
import { q, one, withAdvisoryLock } from '../db.js';
import { dateOf } from '../field/store.js';
import { fail } from '../crm/store.js';
import { registerJob, enqueue } from '../jobs.js';
import { sheetsClient, quoteTab, colLetter } from '../integrations/sheets.js';
import { parseSheetUrl, nextBackoff, DEFAULT_QUIET, inQuiet } from '../field/sheet-sync.js';
import * as team from '../field/team.js';
import * as charts from './charts.js';
import { REALTY_FORMULA_TABS, REALTY_TABS, realtyTabKeys } from './realty-sheet-map.js';

const BAD = '\u001eINVALID:';
const norm = (v) => String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const empty = (v) => v == null || String(v).trim() === '';

function moneyCents(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  if (s.endsWith('-')) { negative = !negative; s = s.slice(0, -1); }
  s = s.replace(/[,$\s]/g, '');
  const m = s.match(/^([+-]?)(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) throw new Error('Money is not a valid amount');
  const sign = negative ? -1n : m[1] === '-' ? -1n : 1n;
  const whole = BigInt(m[2]);
  const fraction = BigInt((m[3] || '').padEnd(2, '0'));
  return String(sign * (whole * 100n + fraction));
}

function canon(type, raw) {
  const v = String(raw ?? '').trim();
  if (!v) return '';
  if (type === 'money') return moneyCents(v);
  if (type === 'number') {
    const s = v.replace(/[,%\s]/g, '').replace(/,/g, '');
    if (!/^-?\d+(?:\.\d+)?$/.test(s)) throw new Error('Number is not valid');
    return String(Number(s));
  }
  if (type === 'date') return dateOf(v, 'Sheet date') || '';
  if (type === 'bool') {
    const s = v.toLowerCase();
    if (['yes', 'true', '1', 'paid', 'cleared', 'on file', 'active'].includes(s)) return '1';
    if (['no', 'false', '0', 'unpaid', 'uncleared', 'not on file', 'inactive'].includes(s)) return '0';
    throw new Error('Boolean value is not recognized');
  }
  return v;
}

export function canonRealtySheet(type, raw) {
  try { return canon(type, raw); } catch { return BAD + String(raw ?? '').slice(0, 160); }
}

export function realtySheetValue(type, canonical) {
  const v = String(canonical ?? '');
  if (!v) return '';
  if (v.startsWith(BAD)) throw new Error('Unrecognized sheet value is held for review');
  if (type === 'money') {
    const n = BigInt(v); const abs = n < 0n ? -n : n;
    return `${n < 0n ? '-' : ''}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
  }
  if (type === 'date') {
    const [y, m, d] = v.split('-');
    return `${Number(m)}/${Number(d)}/${y}`;
  }
  if (type === 'bool') return v === '1' ? 'Yes' : 'No';
  if (type === 'number') return v;
  return /^[=+@-]/.test(v) ? `'${v}` : v;
}

function keyOf(spec, rawByHeader) {
  const parts = spec.key.map((h) => String(rawByHeader.get(norm(h)) ?? '').trim());
  const required = spec.keyRequired || spec.key;
  return required.every((h) => String(rawByHeader.get(norm(h)) ?? '').trim()) ? parts.join('\u001f') : '';
}

// Find the actual header row by Tally's anchor columns. The returned row numbers are hints only; row identity is a key.
export function parseRealtyTab(tabKey, rows) {
  const spec = REALTY_TABS[tabKey];
  if (!spec) throw new Error('Unknown Realty Books tab');
  const headerAt = (rows || []).findIndex((row) => {
    const h = new Set((row || []).map(norm));
    return spec.anchor.every((x) => h.has(norm(x)));
  });
  if (headerAt < 0) return { title: spec.title, headerAt: -1, headers: [], columns: {}, records: [], duplicateKeys: [], missingHeaders: [...spec.anchor], missingKeys: 0, missingKeyRows: [] };
  const headers = (rows[headerAt] || []).map((x) => String(x ?? '').trim());
  const byHeader = new Map(headers.map((h, i) => [norm(h), i]));
  const columns = Object.fromEntries(Object.entries(spec.fields).filter(([, h]) => byHeader.has(norm(h))).map(([field, h]) => [field, byHeader.get(norm(h))]));
  const missingHeaders = [...new Set([...Object.values(spec.fields), ...spec.key])].filter((h) => !byHeader.has(norm(h)));
  if (spec.rowShape === 'columns') {
    const records = []; const seenLists = new Set(); const duplicateKeys = [];
    for (const [field, header] of Object.entries(spec.fields)) {
      const col = byHeader.get(norm(header));
      if (col == null) continue;
      for (let i = headerAt + 1; i < rows.length; i++) {
        const value = String(rows[i]?.[col] ?? '').trim();
        if (!value) continue;
        const key = `${field}\u001f${value}`;
        if (seenLists.has(key)) { duplicateKeys.push(key); continue; }
        seenLists.add(key);
        records.push({ key, rowHint: i + 1, fields: { [field]: value } });
      }
    }
    return { title: spec.title, headerAt, headers, columns, records, duplicateKeys, missingHeaders, missingKeys: 0, missingKeyRows: [] };
  }
  const seen = new Set(); const duplicateKeys = []; const records = []; const missingKeyRows = [];
  for (let i = headerAt + 1; i < rows.length; i++) {
    const row = rows[i] || [];
    const raw = new Map(headers.map((h, col) => [norm(h), String(row[col] ?? '').trim()]));
    if (![...raw.values()].some(Boolean)) continue;
    const key = keyOf(spec, raw);
    if (!key) { missingKeyRows.push(i + 1); continue; }
    if (seen.has(key)) { duplicateKeys.push(key); continue; }
    seen.add(key);
    const record = {};
    for (const [field, header] of Object.entries(spec.fields)) {
      const col = byHeader.get(norm(header));
      if (col == null || spec.formulas.includes(header)) continue;
      record[field] = canonRealtySheet(spec.types[field] || 'text', row[col]);
    }
    records.push({ key, rowHint: i + 1, fields: record });
  }
  return { title: spec.title, headerAt, headers, columns, records, duplicateKeys, missingHeaders, missingKeys: missingKeyRows.length, missingKeyRows };
}

// Per-cell three-way merge. RankHub wins a same-cell conflict; the caller keeps both values in the row review record.
export function mergeRealtyCells(base = {}, sheet = {}, app = {}) {
  const result = {}; const push = {}; const pull = {}; const conflicts = [];
  const fields = new Set([...Object.keys(base), ...Object.keys(sheet), ...Object.keys(app)]);
  for (const f of fields) {
    const b = String(base[f] ?? ''); const sh = String(sheet[f] ?? ''); const ap = String(app[f] ?? '');
    if (sh === ap) result[f] = ap;
    else if (sh === b) { result[f] = ap; push[f] = ap; }
    else if (ap === b) { result[f] = sh; pull[f] = sh; }
    else { result[f] = ap; push[f] = ap; conflicts.push({ field: f, sheet: sh, rankhub: ap }); }
  }
  return { fields: result, push, pull, conflicts };
}

export function realtyFormulaHeaders(tabKey) {
  return [...(REALTY_TABS[tabKey]?.formulas || [])];
}

// -------------------- Realty workbook runtime --------------------
// This is a separate connector from Field -> Import Sheet (Roofing Books). It stores mapped rows in its own tables, keeps
// formula cells out of writes, and only posts typed Realty deal/cost projections. Other workbook tabs remain canonical
// mapped records in books_realty_sync_rows until a dedicated Books workflow consumes them.
export const REALTY_SHEET_JOB = 'books/realty-sheet-sync';
export const REALTY_FULL_EVERY_MS = 15 * 60 * 1000;
const runtime = { http: undefined, token: undefined, now: () => new Date() };
export function configureRealtySheet(o = {}) { Object.assign(runtime, o); }
const clientFor = (workspaceId) => sheetsClient({ workspaceId, ...(runtime.http ? { http: runtime.http } : {}), ...(runtime.token ? { token: runtime.token } : {}) });
const disabledGlobally = () => process.env.REALTY_SHEET_SYNC_DISABLED === '1';
const parseJson = (v, fallback = {}) => { try { return typeof v === 'string' ? JSON.parse(v || '{}') : (v || fallback); } catch { return fallback; } };
const entityKey = (tabKey, key) => crypto.createHash('sha256').update(`${tabKey}\u001f${key}`).digest('hex');
const fieldValue = (v) => String(v ?? '');
const hasBad = (fields) => Object.values(fields || {}).some((v) => String(v ?? '').startsWith(BAD));
const jsonFields = (v) => parseJson(v, {});
const sameFields = (a = {}, b = {}) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].every((key) => fieldValue(a?.[key]) === fieldValue(b?.[key]));
const stableJson = (v) => JSON.stringify(v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]])) : v);
const jsonList = (v) => { const parsed = parseJson(v, []); return Array.isArray(parsed) ? parsed : []; };
function displayConflicts(spec, raw) {
  return jsonList(raw).map((item) => {
    const field = String(item.field || ''); const type = spec.types[field] || 'text';
    const display = (value) => { try { return realtySheetValue(type, value); } catch { return 'Needs review'; } };
    return { field, title: spec.fields[field] || field, sheet: display(item.sheet), rankhub: display(item.rankhub) };
  });
}
const accountType = (type) => ({ asset: 'Asset', liability: 'Liability', equity: 'Equity', income: 'Income', expense: 'Expense' }[String(type || '').toLowerCase()] || String(type || ''));
const titleSafe = (raw, fallback) => {
  const title = String(raw ?? fallback).trim().slice(0, 100);
  if (!title || /[\[\]*?:/\\]/.test(title)) fail(400, 'A sheet tab name cannot be blank or contain [ ] * ? : / \\');
  return title;
};

function mappingOf(raw) {
  const saved = parseJson(raw, {});
  return Object.fromEntries(realtyTabKeys.map((key) => [key, titleSafe(saved[key], REALTY_TABS[key].title)]));
}
async function settingsOf(scope) {
  const row = await one('SELECT * FROM books_realty_sync_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return row ? { ...row, mapping_obj: mappingOf(row.mapping) } : null;
}
async function requireRealtyBook(scope) {
  const settings = await charts.settingsRow(scope);
  if (!settings) fail(409, 'Set up Books for this project first, then choose the Real estate chart.');
  if (settings.chart !== 'realtor') fail(409, 'This book uses the Contractor chart. Realty sheet sync requires the RankHub Real estate chart; change the chart in Books Settings before linking.');
  return settings;
}

export async function saveRealtySettings(scope, input = {}) {
  const spreadsheetId = parseSheetUrl(input.sheet_url || input.spreadsheet_url || '');
  if (!spreadsheetId) fail(400, 'Paste a Google Sheets link.');
  await requireRealtyBook(scope);
  const current = await settingsOf(scope);
  const prior = current?.mapping_obj || {};
  const mapping = Object.fromEntries(realtyTabKeys.map((key) => [key, titleSafe(input[`tab_${key}`] ?? prior[key] ?? REALTY_TABS[key].title, REALTY_TABS[key].title)]));
  if (new Set(Object.values(mapping)).size !== realtyTabKeys.length) fail(400, 'Each Realty Books tab must map to a different Google Sheets tab.');
  const raw = JSON.stringify(mapping);
  if (current) {
    await q(`UPDATE books_realty_sync_settings SET spreadsheet_id=?, mapping=?, enabled=0, enabled_by=NULL, dry_run_at=NULL, dry_run_version='',
      dry_run_ok=0, dry_run_summary='', dry_run_details=NULL, last_version='', last_full_at=NULL, next_try_at=NULL, backoff_s=0, last_error='', updated_by=?, mapping_updated_at=NOW(3)
      WHERE workspace_id=? AND project_id=?`, [spreadsheetId, raw, scope.userId ?? null, scope.workspaceId, scope.projectId]);
  } else {
    await q(`INSERT INTO books_realty_sync_settings (workspace_id, project_id, spreadsheet_id, mapping, enabled, updated_by, mapping_updated_at)
      VALUES (?,?,?,?,0,?,NOW(3))`, [scope.workspaceId, scope.projectId, spreadsheetId, raw, scope.userId ?? null]);
  }
  return { saved: true, enabled: false };
}

function dryRunMessage(summary) {
  return `${summary.ok ? 'Ready' : 'Needs attention'}: ${summary.checked_tabs} data tabs, ${summary.rows} rows, ${summary.issues} issue(s).`;
}
async function inspectWorkbook(scope, st) {
  const client = clientFor(scope.workspaceId);
  const [file, info] = await Promise.all([client.version(st.spreadsheet_id), client.tabs(st.spreadsheet_id)]);
  const known = new Set(info.tabs);
  const expectedTitles = [...new Set([...realtyTabKeys.map((key) => st.mapping_obj[key]), ...REALTY_FORMULA_TABS])];
  const missingTabs = expectedTitles.filter((title) => !known.has(title));
  const readKeys = realtyTabKeys.filter((key) => known.has(st.mapping_obj[key]));
  const values = await client.batchGet(st.spreadsheet_id, readKeys.map((key) => st.mapping_obj[key]));
  const tabs = [];
  let rows = 0; let issues = missingTabs.length;
  const detailLimit = 25;
  for (const key of realtyTabKeys) {
    const title = st.mapping_obj[key];
    if (!known.has(title)) { tabs.push({ key, title, present: false, records: 0, duplicates: 0, missing_headers: [], missing_keys: 0, missing_key_fields: [], missing_key_rows: [], invalid: 0, invalid_rows: [] }); continue; }
    const parsed = parseRealtyTab(key, values[title] || []);
    const invalidRows = parsed.records.filter((row) => hasBad(row.fields)).map((row) => ({
      row: row.rowHint,
      fields: Object.entries(row.fields).filter(([, value]) => String(value ?? '').startsWith(BAD)).map(([field]) => REALTY_TABS[key].fields[field] || field),
    }));
    const missingHeaders = parsed.missingHeaders || [];
    const duplicates = parsed.duplicateKeys?.length || 0;
    const missingKeyRows = parsed.missingKeyRows || [];
    const missingKeys = parsed.missingKeys || missingKeyRows.length;
    const invalid = invalidRows.length;
    const tabIssues = Number(parsed.headerAt < 0) + Number(missingHeaders.length > 0) + Number(duplicates > 0) + Number(missingKeys > 0) + Number(invalid > 0);
    rows += parsed.records.length; issues += tabIssues;
    tabs.push({
      key, title, present: true, records: parsed.records.length, duplicates, missing_headers: missingHeaders,
      missing_keys: missingKeys, missing_key_fields: REALTY_TABS[key].keyRequired || REALTY_TABS[key].key,
      missing_key_rows: missingKeyRows.slice(0, detailLimit), invalid,
      invalid_rows: invalidRows.slice(0, detailLimit),
    });
  }
  return { spreadsheet_title: info.title, version: file.version, checked_tabs: realtyTabKeys.length, rows, issues, missing_tabs: missingTabs, tabs, ok: issues === 0 };
}

export async function dryRunRealtySync(scope) {
  await requireRealtyBook(scope);
  const st = await settingsOf(scope);
  if (!st) fail(409, 'Save a Realty Books sheet link first.');
  const summary = await inspectWorkbook(scope, st);
  await q(`UPDATE books_realty_sync_settings SET dry_run_at=NOW(3), dry_run_version=?, dry_run_ok=?, dry_run_summary=?, dry_run_details=?, last_error=''
    WHERE id=? AND workspace_id=? AND project_id=? AND spreadsheet_id=? AND mapping <=> ? AND mapping_updated_at <=> ?`, [
    summary.version, summary.ok ? 1 : 0, dryRunMessage(summary).slice(0, 500), JSON.stringify(summary),
    st.id, scope.workspaceId, scope.projectId, st.spreadsheet_id, st.mapping, st.mapping_updated_at,
  ]);
  const current = await settingsOf(scope);
  const sameDate = (a, b) => (a == null && b == null) || (a != null && b != null && new Date(a).getTime() === new Date(b).getTime());
  if (!current || String(current.spreadsheet_id) !== String(st.spreadsheet_id) || String(current.mapping || '') !== String(st.mapping || '')
    || !sameDate(current.mapping_updated_at, st.mapping_updated_at) || String(current.dry_run_version || '') !== String(summary.version || '')
    || Number(current.dry_run_ok) !== (summary.ok ? 1 : 0) || !current.dry_run_at) {
    fail(409, 'The Realty Books link or mapping changed while the dry run was running. Review the current settings and run it again.');
  }
  return summary;
}

export async function enableRealtySync(scope) {
  await requireRealtyBook(scope);
  const st = await settingsOf(scope);
  if (!st) fail(409, 'Save a Realty Books sheet link first.');
  if (!st.dry_run_at || !Number(st.dry_run_ok)) fail(409, 'Run a clean dry run before turning on sync.');
  const file = await clientFor(scope.workspaceId).version(st.spreadsheet_id);
  if (String(file.version) !== String(st.dry_run_version)) fail(409, 'The workbook changed after the dry run. Run it again before enabling sync.');
  await q(`UPDATE books_realty_sync_settings SET enabled=1, enabled_by=?, last_error='', next_try_at=NULL, backoff_s=0, updated_by=?
    WHERE id=? AND workspace_id=? AND project_id=? AND spreadsheet_id=? AND mapping <=> ? AND dry_run_at=? AND dry_run_version=? AND dry_run_ok=1 AND mapping_updated_at <=> ?`, [
    scope.userId ?? null, scope.userId ?? null, st.id, scope.workspaceId, scope.projectId, st.spreadsheet_id, st.mapping, st.dry_run_at, st.dry_run_version, st.mapping_updated_at,
  ]);
  const current = await settingsOf(scope);
  const sameDate = (a, b) => (a == null && b == null) || (a != null && b != null && new Date(a).getTime() === new Date(b).getTime());
  if (!current || !Number(current.enabled) || Number(current.enabled_by) !== Number(scope.userId)
    || String(current.spreadsheet_id) !== String(st.spreadsheet_id) || String(current.mapping || '') !== String(st.mapping || '')
    || !sameDate(current.mapping_updated_at, st.mapping_updated_at) || !sameDate(current.dry_run_at, st.dry_run_at)
    || String(current.dry_run_version || '') !== String(st.dry_run_version || '') || !Number(current.dry_run_ok)) {
    fail(409, 'The Realty Books link or mapping changed while sync was being enabled. Run a fresh dry run and try again.');
  }
  return { enabled: true };
}
export async function disableRealtySync(scope) {
  const r = await q('UPDATE books_realty_sync_settings SET enabled=0, enabled_by=NULL, next_try_at=NULL WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Realty Books sheet sync is not set up.');
  return { enabled: false };
}

export async function realtySyncStatus(scope) {
  const st = await settingsOf(scope);
  if (!st) return { configured: false, enabled: false, mapping: Object.fromEntries(realtyTabKeys.map((key) => [key, REALTY_TABS[key].title])), rows: [], global_off: disabledGlobally() };
  const counts = await q(`SELECT tab_key, state, COUNT(*) AS n FROM books_realty_sync_rows WHERE workspace_id=? AND project_id=? GROUP BY tab_key,state`, [scope.workspaceId, scope.projectId]).catch(() => []);
  const byTab = new Map();
  for (const row of counts) {
    if (!byTab.has(row.tab_key)) byTab.set(row.tab_key, { key: row.tab_key, title: st.mapping_obj[row.tab_key] || REALTY_TABS[row.tab_key]?.title || row.tab_key, rows: 0, held: 0, conflicts: 0 });
    const item = byTab.get(row.tab_key); const n = Number(row.n) || 0; item.rows += n;
    if (row.state === 'invalid' || row.state === 'held') item.held += n;
    if (row.state === 'conflict') item.conflicts += n;
  }
  return {
    configured: true, enabled: !!Number(st.enabled), spreadsheet_id: st.spreadsheet_id, spreadsheet_url: `https://docs.google.com/spreadsheets/d/${encodeURIComponent(st.spreadsheet_id)}/edit`,
    mapping: st.mapping_obj, dry_run_at: st.dry_run_at, dry_run_ok: !!Number(st.dry_run_ok), dry_run_summary: st.dry_run_summary,
    dry_run_details: parseJson(st.dry_run_details, null),
    last_pull_at: st.last_pull_at, last_full_at: st.last_full_at, last_push_at: st.last_push_at, last_error: st.last_error || '', last_result: parseJson(st.last_result, {}),
    next_try_at: st.next_try_at, backoff_s: Number(st.backoff_s) || 0, rows: [...byTab.values()], global_off: disabledGlobally(), chart: (await charts.settingsRow(scope))?.chart || '',
  };
}

export async function realtyTabRows(scope, tabKey, { limit = 50, offset = 0, editKey = '' } = {}) {
  const spec = REALTY_TABS[tabKey];
  if (!spec) fail(400, 'Pick a Realty Books tab.');
  const take = Math.max(1, Math.min(100, Number(limit) || 50));
  const skip = Math.max(0, Math.min(1000000, Number(offset) || 0));
  const [count, rows] = await Promise.all([
    one('SELECT COUNT(*) AS n FROM books_realty_sync_rows WHERE workspace_id=? AND project_id=? AND tab_key=?', [scope.workspaceId, scope.projectId, tabKey]),
    q(`SELECT entity_key,payload,base,conflicts,state,note,last_writer,last_synced_at FROM books_realty_sync_rows WHERE workspace_id=? AND project_id=? AND tab_key=? ORDER BY id DESC LIMIT ? OFFSET ?`, [scope.workspaceId, scope.projectId, tabKey, take, skip]),
  ]);
  const editableKeys = new Set(spec.key.map(norm));
  const keyFields = new Set(Object.entries(spec.fields).filter(([, header]) => editableKeys.has(norm(header))).map(([field]) => field));
  const items = rows.map((row) => {
    const fields = jsonFields(row.payload);
    const display_fields = Object.fromEntries(Object.entries(fields).map(([field, value]) => {
      try { return [field, realtySheetValue(spec.types[field] || 'text', value)]; } catch { return [field, 'Needs review']; }
    }));
    return { key: String(row.entity_key), fields, display_fields, display_conflicts: displayConflicts(spec, row.conflicts), state: row.state, note: row.note || '', last_writer: row.last_writer || '', last_synced_at: row.last_synced_at };
  });
  const selected = editKey && /^[a-f0-9]{64}$/.test(editKey) ? items.find((row) => row.key === editKey) || (await one(
    'SELECT entity_key,payload,base,conflicts,state,note,last_writer,last_synced_at FROM books_realty_sync_rows WHERE workspace_id=? AND project_id=? AND tab_key=? AND entity_key=?',
    [scope.workspaceId, scope.projectId, tabKey, editKey],
  )) : null;
  let edit = selected;
  if (edit && !edit.fields) edit = { key: String(edit.entity_key), fields: jsonFields(edit.payload), display_conflicts: displayConflicts(spec, edit.conflicts), state: edit.state, note: edit.note || '', last_writer: edit.last_writer || '', last_synced_at: edit.last_synced_at };
  if (edit?.fields && !edit.display_fields) edit.display_fields = Object.fromEntries(Object.entries(edit.fields).map(([field, value]) => {
    try { return [field, realtySheetValue(spec.types[field] || 'text', value)]; } catch { return [field, 'Needs review']; }
  }));
  const columns = Object.entries(spec.fields).map(([field, title]) => ({ field, title, type: spec.types[field] || 'text', key: keyFields.has(field), formula: spec.formulas.includes(title) }));
  return { tab: tabKey, title: spec.title, direction: spec.direction, columns, rows: items, total: Number(count?.n) || 0, limit: take, offset: skip, edit: edit || null, can_edit: spec.rowShape !== 'columns' };
}

export async function updateRealtyRow(scope, tabKey, rowKey, input = {}) {
  const spec = REALTY_TABS[tabKey];
  if (!spec || !/^[a-f0-9]{64}$/.test(String(rowKey || ''))) fail(400, 'Pick a saved Realty Books row.');
  if (spec.rowShape === 'columns') fail(409, 'List values are edited in the workbook so their row identity stays clear.');
  const old = await one('SELECT payload,base,model_kind,model_id FROM books_realty_sync_rows WHERE workspace_id=? AND project_id=? AND tab_key=? AND entity_key=?', [scope.workspaceId, scope.projectId, tabKey, rowKey]);
  if (!old) fail(404, 'That Realty Books row was not found. Refresh the page and try again.');
  const fields = jsonFields(old.payload); const keyHeaders = new Set(spec.key.map(norm));
  for (const [field, header] of Object.entries(spec.fields)) {
    if (keyHeaders.has(norm(header)) || spec.formulas.includes(header) || input[`field_${field}`] === undefined) continue;
    const raw = String(input[`field_${field}`] ?? '');
    if (raw.length > 2000) fail(400, 'A Realty Books cell is too long to save.');
    const canonical = canonRealtySheet(spec.types[field] || 'text', raw);
    if (canonical.startsWith(BAD)) fail(400, `The ${header} value is not valid. Correct it and save again.`);
    fields[field] = canonical;
  }
  let model = old.model_kind ? { kind: old.model_kind, id: Number(old.model_id) || null } : null;
  if (tabKey === 'master' || tabKey === 'costing') {
    model = await projectTyped(scope, tabKey, fields);
    if (model.held) fail(409, tabKey === 'costing' ? 'Add this Deal ID to Master List before saving its costs.' : 'A required deal field is missing.');
  }
  await saveSyncRow(scope, tabKey, String(rowKey), {
    fields, base: jsonFields(old.base), rowHint: null, model, state: 'ok', note: 'Edited in RankHub; pending the next sheet sync.', writer: 'app',
  });
  const settings = await settingsOf(scope);
  if (settings?.enabled && !disabledGlobally()) await enqueueRealtySync(scope);
  return { saved: true, queued: !!settings?.enabled };
}

function cellData(tabKey, parsed, row, fields) {
  const spec = REALTY_TABS[tabKey]; const data = [];
  for (const [field, canonical] of Object.entries(fields || {})) {
    const col = parsed.columns?.[field];
    if (col == null || spec.formulas.includes(spec.fields[field])) continue;
    data.push({ range: `${quoteTab(parsed.title)}!${colLetter(col)}${row}`, values: [[realtySheetValue(spec.types[field] || 'text', canonical)]] });
  }
  return data;
}
function appFieldsFromTyped(tabKey, row) {
  const f = jsonFields(row.extra_data);
  if (tabKey === 'master') {
    f.deal_id = fieldValue(row.deal_id);
    f.date_closed = row.date_closed ? dateOf(row.date_closed, 'Closing date') : (f.date_closed || '');
    f.square_feet = row.square_feet == null ? (f.square_feet || '') : String(row.square_feet);
    f.list_price = row.list_price_cents == null ? (f.list_price || '') : String(row.list_price_cents);
    f.commission_percent = row.commission_percent == null ? (f.commission_percent || '') : String(row.commission_percent);
    f.commission = row.commission_cents == null ? (f.commission || '') : String(row.commission_cents);
    for (const field of ['property_type', 'consult_date', 'agreement_date', 'under_contract_date', 'inspection_date', 'appraisal_date', 'closing_date', 'mls_number', 'coop_agent', 'lender_title']) if (row[field] != null && row[field] !== '') f[field] = String(row[field]);
  } else {
    for (const [field, column] of Object.entries({ actual_revenue: 'actual_revenue_cents', marketing_spend: 'marketing_spend_cents', photography_staging: 'photography_staging_cents', referral_fees: 'referral_fees_cents', brokerage_split: 'brokerage_split_cents', other_costs: 'other_costs_cents', agent_split: 'agent_split_cents', company_overhead: 'company_overhead_cents' })) {
      if (row[column] != null) f[field] = String(row[column]);
    }
    if (row.cost_on) f.date = dateOf(row.cost_on, 'Cost date');
    if (row.cost_notes) f.cost_notes = row.cost_notes;
  }
  return f;
}
async function typedRows(scope, tabKey) {
  if (tabKey === 'master') return q('SELECT * FROM books_realty_deals WHERE workspace_id=? AND project_id=? ORDER BY id', [scope.workspaceId, scope.projectId]);
  if (tabKey === 'costing') return q(`SELECT c.*, d.deal_id FROM books_deal_costs c LEFT JOIN books_realty_deals d ON d.id=c.realty_deal_id AND d.project_id=c.project_id
    WHERE c.workspace_id=? AND c.project_id=? ORDER BY c.id`, [scope.workspaceId, scope.projectId]);
  return [];
}
function typedKey(tabKey, row) {
  return tabKey === 'master' ? row.deal_id : (row.deal_id || '');
}

async function projectTyped(scope, tabKey, fields) {
  if (hasBad(fields)) return { kind: tabKey === 'master' ? 'deal' : 'cost', id: null, held: true };
  if (tabKey === 'master') {
    const dealId = String(fields.deal_id || '').trim();
    if (!dealId) return { kind: 'deal', id: null, held: true };
    const extra = JSON.stringify(fields);
    await q(`INSERT INTO books_realty_deals (workspace_id,project_id,deal_id,date_closed,square_feet,list_price_cents,commission_percent,commission_cents,
      property_type,consult_date,agreement_date,under_contract_date,inspection_date,appraisal_date,closing_date,mls_number,coop_agent,lender_title,extra_data)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE date_closed=VALUES(date_closed),square_feet=VALUES(square_feet),list_price_cents=VALUES(list_price_cents),
      commission_percent=VALUES(commission_percent),commission_cents=VALUES(commission_cents),property_type=VALUES(property_type),consult_date=VALUES(consult_date),agreement_date=VALUES(agreement_date),
      under_contract_date=VALUES(under_contract_date),inspection_date=VALUES(inspection_date),appraisal_date=VALUES(appraisal_date),closing_date=VALUES(closing_date),mls_number=VALUES(mls_number),
      coop_agent=VALUES(coop_agent),lender_title=VALUES(lender_title),extra_data=VALUES(extra_data),updated_at=NOW(3)`, [
      scope.workspaceId, scope.projectId, dealId, fields.date_closed || null, fields.square_feet || null,
      fields.list_price ? BigInt(fields.list_price) : null, fields.commission_percent || null, fields.commission ? BigInt(fields.commission) : null,
      fields.property_type || '', fields.consult_date || null, fields.agreement_date || null, fields.under_contract_date || null, fields.inspection_date || null,
      fields.appraisal_date || null, fields.closing_date || null, fields.mls_number || '', fields.coop_agent || '', fields.lender_title || '', extra,
    ]);
    const row = await one('SELECT id FROM books_realty_deals WHERE project_id=? AND deal_id=?', [scope.projectId, dealId]);
    const job = await one('SELECT id,opportunity_id FROM field_jobs WHERE workspace_id=? AND project_id=? AND book=\'realty\' AND job_code=? AND archived_at IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, dealId]);
    if (row && job) await q('UPDATE books_realty_deals SET job_id=?,opportunity_id=?,updated_at=NOW(3) WHERE workspace_id=? AND project_id=? AND id=?', [Number(job.id), job.opportunity_id || null, scope.workspaceId, scope.projectId, Number(row.id)]);
    return { kind: 'deal', id: Number(row?.id) || null, held: false };
  }
  const dealId = String(fields.deal_id || '').trim();
  if (!dealId) return { kind: 'cost', id: null, held: true };
  const deal = await one('SELECT id FROM books_realty_deals WHERE workspace_id=? AND project_id=? AND deal_id=?', [scope.workspaceId, scope.projectId, dealId]);
  if (!deal) return { kind: 'cost', id: null, held: true };
  await q(`INSERT INTO books_deal_costs (workspace_id,project_id,realty_deal_id,job_id,cost_on,actual_revenue_cents,marketing_spend_cents,photography_staging_cents,
    referral_fees_cents,brokerage_split_cents,other_costs_cents,cost_notes,agent_split_cents,company_overhead_cents,extra_data)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE job_id=VALUES(job_id),cost_on=VALUES(cost_on),actual_revenue_cents=VALUES(actual_revenue_cents),marketing_spend_cents=VALUES(marketing_spend_cents),
    photography_staging_cents=VALUES(photography_staging_cents),referral_fees_cents=VALUES(referral_fees_cents),brokerage_split_cents=VALUES(brokerage_split_cents),
    other_costs_cents=VALUES(other_costs_cents),cost_notes=VALUES(cost_notes),agent_split_cents=VALUES(agent_split_cents),company_overhead_cents=VALUES(company_overhead_cents),extra_data=VALUES(extra_data),updated_at=NOW(3)`, [
    scope.workspaceId, scope.projectId, Number(deal.id), deal.job_id || null, fields.date || null,
    fields.actual_revenue ? BigInt(fields.actual_revenue) : null, fields.marketing_spend ? BigInt(fields.marketing_spend) : null,
    fields.photography_staging ? BigInt(fields.photography_staging) : null, fields.referral_fees ? BigInt(fields.referral_fees) : null,
    fields.brokerage_split ? BigInt(fields.brokerage_split) : null, fields.other_costs ? BigInt(fields.other_costs) : null, String(fields.cost_notes || '').slice(0, 1000),
    fields.agent_split ? BigInt(fields.agent_split) : null, fields.company_overhead ? BigInt(fields.company_overhead) : null, JSON.stringify(fields),
  ]);
  const row = await one('SELECT id FROM books_deal_costs WHERE project_id=? AND realty_deal_id=?', [scope.projectId, Number(deal.id)]);
  return { kind: 'cost', id: Number(row?.id) || null, held: false };
}

async function storedRows(scope, tabKey) {
  const rows = await q('SELECT entity_key,payload,base,conflicts,row_hint,model_kind,model_id,state FROM books_realty_sync_rows WHERE workspace_id=? AND project_id=? AND tab_key=?', [scope.workspaceId, scope.projectId, tabKey]);
  return new Map(rows.map((r) => [String(r.entity_key), { ...r, payload_obj: jsonFields(r.payload), base_obj: jsonFields(r.base), conflicts_obj: jsonList(r.conflicts) }]));
}
async function saveSyncRow(scope, tabKey, key, { fields, base, conflicts = [], rowHint, model, state, note, writer }) {
  await q(`INSERT INTO books_realty_sync_rows (workspace_id,project_id,tab_key,entity_key,model_kind,model_id,row_hint,payload,base,conflicts,state,note,last_writer,last_synced_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NOW(3)) ON DUPLICATE KEY UPDATE model_kind=VALUES(model_kind),model_id=VALUES(model_id),row_hint=VALUES(row_hint),payload=VALUES(payload),base=VALUES(base),conflicts=VALUES(conflicts),
    state=VALUES(state),note=VALUES(note),last_writer=VALUES(last_writer),last_synced_at=NOW(3),updated_at=NOW(3)`, [
    scope.workspaceId, scope.projectId, tabKey, key, model?.kind || '', model?.id || null, rowHint || null,
    JSON.stringify(fields), JSON.stringify(base), JSON.stringify(conflicts || []), state, String(note || '').slice(0, 255), writer || '',
  ]);
}

async function pushChart(scope, st, parsed, rows, out) {
  const accounts = await charts.listAccounts(scope);
  const byName = new Map(parsed.records.map((r) => [String(r.fields.account_name || '').trim().toLowerCase(), r]));
  const writes = []; const newRows = [];
  let updatedRows = 0;
  for (const account of accounts) {
    const fields = { account_type: accountType(account.type), account_name: account.name, type_lookup: account.detail_type, description: account.description || '' };
    const old = byName.get(String(account.name).trim().toLowerCase());
    if (old) {
      const changed = Object.fromEntries(Object.entries(fields).filter(([field, value]) => fieldValue(old.fields[field]) !== fieldValue(value)));
      const patch = cellData('coa', parsed, old.rowHint, changed);
      if (patch.length) { writes.push(...patch); updatedRows += 1; }
    }
    else newRows.push(fields);
  }
  let next = Math.max(rows.length, parsed.headerAt + 1) + 1;
  const props = (await clientFor(scope.workspaceId).sheetProps(st.spreadsheet_id)).find((p) => p.title === parsed.title);
  for (const fields of newRows) {
    for (const d of cellData('coa', parsed, next, fields)) writes.push(d);
    next += 1;
  }
  if (next - 1 > Number(props?.rowCount || 0) && props?.sheetId != null) {
    await clientFor(scope.workspaceId).structure(st.spreadsheet_id, [{ appendDimension: { sheetId: props.sheetId, dimension: 'ROWS', length: next - Number(props.rowCount) + 100 } }]);
  }
  for (let i = 0; i < writes.length; i += 500) await clientFor(scope.workspaceId).batchUpdate(st.spreadsheet_id, writes.slice(i, i + 500));
  out.rows += accounts.length; out.pushed += writes.length; out.appended += newRows.length; out.updated += updatedRows;
}

async function pushExistingAr(scope, st, parsed, out, client) {
  const rows = await q(`SELECT d.deal_id,d.job_id,d.closing_date,d.commission_cents,d.extra_data,c.name AS client_name,
      co.brokerage_split_cents,co.referral_fees_cents,
      (SELECT CASE WHEN COUNT(*)>0 THEN SUM(a.amount_cents) ELSE NULL END FROM field_ar a WHERE a.workspace_id=d.workspace_id AND a.project_id=d.project_id AND a.job_id=d.job_id) AS receivable_cents,
      (SELECT CASE WHEN COUNT(*)>0 THEN SUM(a.paid_cents) ELSE NULL END FROM field_ar a WHERE a.workspace_id=d.workspace_id AND a.project_id=d.project_id AND a.job_id=d.job_id) AS received_cents
    FROM books_realty_deals d
    LEFT JOIN field_jobs j ON j.id=d.job_id AND j.workspace_id=d.workspace_id AND j.project_id=d.project_id
    LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id
    LEFT JOIN books_deal_costs co ON co.realty_deal_id=d.id AND co.workspace_id=d.workspace_id AND co.project_id=d.project_id
    WHERE d.workspace_id=? AND d.project_id=?`, [scope.workspaceId, scope.projectId]);
  const byDeal = new Map(rows.map((row) => {
    const f = jsonFields(row.extra_data);
    const fields = {
      brokerage: f.brokerage || '', status: f.status || '', deal_id: String(row.deal_id), side: f.side || '', client: row.client_name || f.client_name || '',
      closing_date: row.closing_date ? dateOf(row.closing_date, 'Closing date') : (f.closing_date || ''),
      commission_due: row.receivable_cents == null ? '' : String(row.receivable_cents),
      contract_price: f.contract_price || '', gross_commission: row.commission_cents == null ? (f.commission || '') : String(row.commission_cents),
      brokerage_split: row.brokerage_split_cents == null ? '' : String(row.brokerage_split_cents),
      referral_fee: row.referral_fees_cents == null ? '' : String(row.referral_fees_cents),
      received: row.received_cents == null ? '' : String(row.received_cents),
    };
    return [String(row.deal_id).trim(), fields];
  }));
  const writes = []; let updatedRows = 0;
  for (const record of parsed.records) {
    const fields = byDeal.get(String(record.fields.deal_id || '').trim());
    if (!fields) continue;
    const changed = Object.fromEntries(Object.entries(fields).filter(([field, value]) => fieldValue(record.fields[field]) !== fieldValue(value)));
    const cellWrites = cellData('ar', parsed, record.rowHint, changed);
    if (cellWrites.length) { writes.push(...cellWrites); updatedRows += 1; }
  }
  for (let i = 0; i < writes.length; i += 500) await client.batchUpdate(st.spreadsheet_id, writes.slice(i, i + 500));
  out.rows += parsed.records.length; out.updated += updatedRows; out.pushed += writes.length;
}

async function syncPass(scope, st, log = () => {}) {
  const client = clientFor(scope.workspaceId);
  const [info, props] = await Promise.all([client.tabs(st.spreadsheet_id), client.sheetProps(st.spreadsheet_id)]);
  const available = new Set(info.tabs);
  const missing = [...realtyTabKeys.map((key) => st.mapping_obj[key]), ...REALTY_FORMULA_TABS].filter((title) => !available.has(title));
  if (missing.length) fail(409, `The linked workbook is missing ${missing.length} mapped tab(s). Update the mapping and run a dry run.`);
  const titles = realtyTabKeys.map((key) => st.mapping_obj[key]);
  const values = await client.batchGet(st.spreadsheet_id, titles);
  const out = { checked_tabs: realtyTabKeys.length, rows: 0, pulled: 0, pushed: 0, appended: 0, updated: 0, conflicts: 0, held: 0, duplicates: 0, missing_keys: 0, formula_tabs_skipped: REALTY_FORMULA_TABS.length };
  const parsedTabs = new Map();
  // Validate every mapped table before the first app projection or spreadsheet write, so a later bad tab cannot leave a partial pass.
  for (const tabKey of realtyTabKeys) {
    const spec = REALTY_TABS[tabKey]; const raw = values[st.mapping_obj[tabKey]] || [];
    const parsed = parseRealtyTab(tabKey, raw);
    if (parsed.headerAt < 0 || parsed.missingHeaders.length) fail(409, `The ${spec.title} tab is missing required headings. Run a dry run to see the headings that need attention.`);
    if (parsed.duplicateKeys.length) fail(409, `The ${spec.title} tab has duplicate row keys. Resolve them, then run a dry run again.`);
    parsedTabs.set(tabKey, { spec, raw, parsed });
    out.missing_keys += parsed.missingKeys || 0;
    out.duplicates += parsed.duplicateKeys.length;
  }
  for (const tabKey of realtyTabKeys) {
    const { spec, raw, parsed } = parsedTabs.get(tabKey);
    if (tabKey === 'coa') { await pushChart(scope, st, parsed, raw, out); continue; }
    if (spec.direction === 'push_existing') { await pushExistingAr(scope, st, parsed, out, client); continue; }
    const prior = await storedRows(scope, tabKey);
    const typed = ['master', 'costing'].includes(tabKey) ? await typedRows(scope, tabKey) : [];
    const typedByKey = new Map(typed.filter((r) => typedKey(tabKey, r)).map((r) => [entityKey(tabKey, typedKey(tabKey, r)), { fields: appFieldsFromTyped(tabKey, r), id: Number(r.id), kind: tabKey === 'master' ? 'deal' : 'cost' }]));
    const seen = new Set(); const appMissing = []; const writeQueue = []; const rowQueue = [];
    for (const rec of parsed.records) {
      const hashed = entityKey(tabKey, rec.key); seen.add(hashed);
      const old = prior.get(hashed);
      const typedApp = typedByKey.get(hashed);
      const app = typedApp?.fields || old?.payload_obj || {};
      const base = old?.base_obj || {};
      const merged = mergeRealtyCells(base, rec.fields, app);
      const canPull = spec.direction === 'both' || spec.direction === 'pull';
      const fields = spec.direction === 'pull' ? rec.fields : canPull ? merged.fields : app;
      const pullChanged = spec.direction === 'pull'
        ? Object.keys(rec.fields).some((key) => fieldValue(rec.fields[key]) !== fieldValue(base[key]))
        : canPull && Object.keys(merged.pull).length > 0;
      const pulledFieldCount = spec.direction === 'pull'
        ? Object.keys(rec.fields).filter((key) => fieldValue(rec.fields[key]) !== fieldValue(base[key])).length
        : Object.keys(merged.pull).length;
      const pushFields = spec.direction === 'both' ? merged.push : {};
      const model = ['master', 'costing'].includes(tabKey)
        ? typedApp && !hasBad(fields) && sameFields(typedApp.fields, fields)
          ? { kind: typedApp.kind, id: typedApp.id, held: false }
          : await projectTyped(scope, tabKey, fields)
        : null;
      const invalid = hasBad(fields) || !!model?.held;
      const conflicts = spec.direction === 'pull' ? 0 : merged.conflicts.length;
      if (conflicts) out.conflicts += conflicts;
      if (invalid) out.held += 1;
      if (pullChanged) out.pulled += pulledFieldCount;
      if (Object.keys(pushFields).length) {
        const cellWrites = cellData(tabKey, parsed, rec.rowHint, pushFields);
        if (cellWrites.length) { writeQueue.push(...cellWrites); out.updated += 1; out.pushed += cellWrites.length; }
      }
      const mergedBase = spec.direction === 'pull' || conflicts || Object.keys(pushFields).length ? fields : merged.fields;
      rowQueue.push({ key: hashed, data: {
        fields, base: mergedBase, conflicts: merged.conflicts, rowHint: rec.rowHint, model,
        state: invalid ? 'held' : conflicts ? 'conflict' : 'ok',
        note: invalid ? (model?.kind === 'cost' && !hasBad(fields) ? 'Deal ID is not present in Master List.' : 'A mapped value needs review.') : conflicts ? 'RankHub kept its value after a two-sided change.' : '',
        writer: conflicts || Object.keys(pushFields).length ? 'app' : pullChanged ? 'sheet' : old?.last_writer || '',
      } });
      out.rows += 1;
    }
    // Missing workbook rows are retained in RankHub and restored for two-way tabs. No sync path deletes a row.
    if (spec.direction === 'both') {
      for (const [hashed, old] of prior) {
        if (seen.has(hashed)) continue;
        if (spec.rowShape === 'columns') continue; // A changed list value is a new dictionary item, not a renamed record.
        const typedApp = typedByKey.get(hashed);
        const fields = typedApp?.fields || old.payload_obj || {};
        if (hasBad(fields)) { out.held += 1; continue; }
        appMissing.push({ hashed, fields, old, model: typedApp ? { kind: typedApp.kind, id: typedApp.id } : (old.model_kind ? { kind: old.model_kind, id: Number(old.model_id) || null } : null) });
      }
      for (const [hashed, typedApp] of typedByKey) {
        if (seen.has(hashed) || prior.has(hashed) || hasBad(typedApp.fields)) continue;
        appMissing.push({ hashed, fields: typedApp.fields, old: null, model: { kind: typedApp.kind, id: typedApp.id } });
      }
      let nextRow = Math.max(raw.length, parsed.headerAt + 1) + 1;
      const grid = props.find((p) => p.title === parsed.title);
      for (const row of appMissing) {
        const writes = cellData(tabKey, parsed, nextRow, row.fields);
        if (writes.length) { writeQueue.push(...writes); out.appended += 1; out.pushed += writes.length; }
        rowQueue.push({ key: row.hashed, data: { fields: row.fields, base: row.fields, conflicts: [], rowHint: nextRow, model: row.model, state: 'ok', note: '', writer: 'app' } });
        nextRow += 1;
      }
      if (appMissing.length && nextRow - 1 > Number(grid?.rowCount || 0) && grid?.sheetId != null) {
        await client.structure(st.spreadsheet_id, [{ appendDimension: { sheetId: grid.sheetId, dimension: 'ROWS', length: nextRow - Number(grid.rowCount) + 100 } }]);
      }
    }
    for (let i = 0; i < writeQueue.length; i += 500) await client.batchUpdate(st.spreadsheet_id, writeQueue.slice(i, i + 500));
    for (const row of rowQueue) {
      const old = prior.get(row.key); const data = row.data;
      const same = old && stableJson(old.payload_obj) === stableJson(data.fields) && stableJson(old.base_obj) === stableJson(data.base)
        && stableJson(old.conflicts_obj || []) === stableJson(data.conflicts || [])
        && Number(old.row_hint || 0) === Number(data.rowHint || 0) && String(old.model_kind || '') === String(data.model?.kind || '')
        && Number(old.model_id || 0) === Number(data.model?.id || 0) && String(old.state || '') === String(data.state || '')
        && String(old.note || '') === String(data.note || '') && String(old.last_writer || '') === String(data.writer || '');
      if (!same) await saveSyncRow(scope, tabKey, row.key, data);
    }
  }
  log('info', `realty sheet p${scope.projectId}: ${out.rows} rows, ${out.pulled} fields pulled, ${out.pushed} fields pushed, ${out.conflicts} conflicts, ${out.held} held`);
  return out;
}

async function appSignature(scope) {
  const [accounts, deals, costs, accountRows, mappedRows, receivables, jobs, contacts] = await Promise.all([
    one('SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS m FROM books_accounts WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]),
    one('SELECT COUNT(*) AS n, COALESCE(MAX(updated_at),0) AS m FROM books_realty_deals WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]),
    one('SELECT COUNT(*) AS n, COALESCE(MAX(updated_at),0) AS m FROM books_deal_costs WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]),
    q('SELECT number,name,type,detail_type,active,description FROM books_accounts WHERE workspace_id=? AND project_id=? ORDER BY number', [scope.workspaceId, scope.projectId]),
    one('SELECT COUNT(*) AS n, COALESCE(MAX(updated_at),0) AS m FROM books_realty_sync_rows WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]),
    q('SELECT job_id,COUNT(*) AS n,COALESCE(SUM(amount_cents),0) AS a,COALESCE(SUM(paid_cents),0) AS p FROM field_ar WHERE workspace_id=? AND project_id=? GROUP BY job_id ORDER BY job_id', [scope.workspaceId, scope.projectId]),
    one('SELECT COUNT(*) AS n, COALESCE(MAX(updated_at),0) AS m FROM field_jobs WHERE workspace_id=? AND project_id=? AND book=\'realty\'', [scope.workspaceId, scope.projectId]),
    one('SELECT COUNT(*) AS n, COALESCE(MAX(revision),0) AS m FROM crm_contacts WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]),
  ]);
  const stamp = (v) => v instanceof Date ? v.toISOString() : String(v ?? '');
  const accountHash = crypto.createHash('sha256').update(JSON.stringify(accountRows)).digest('hex');
  const receivableHash = crypto.createHash('sha256').update(JSON.stringify(receivables)).digest('hex');
  const signature = [accounts?.n, accounts?.m, accountHash, deals?.n, stamp(deals?.m), costs?.n, stamp(costs?.m), mappedRows?.n, stamp(mappedRows?.m),
    receivableHash, jobs?.n, stamp(jobs?.m), contacts?.n, contacts?.m].join(':');
  return crypto.createHash('sha256').update(signature).digest('hex');
}

async function enabledActorAuthorized(scope, actorId) {
  const id = Number(actorId) || 0;
  if (!id) return false;
  const user = await one('SELECT role,deactivated_at FROM users WHERE id=? AND workspace_id=?', [id, scope.workspaceId]);
  if (!user || user.deactivated_at || !['owner', 'admin'].includes(user.role)) return false;
  const perms = await team.permFlags({ ...scope, userId: id });
  return !!(perms.books_view && perms.money_view && perms.money_edit);
}

export async function syncRealtyProject(scope, { force = false, log = () => {} } = {}) {
  const st = await settingsOf(scope);
  if (!st || !Number(st.enabled) || disabledGlobally()) return { skipped: 'disabled' };
  const now = runtime.now();
  if (!(await enabledActorAuthorized(scope, st.enabled_by))) {
    await q(`UPDATE books_realty_sync_settings SET enabled=0,enabled_by=NULL,next_try_at=NULL,last_error='Sync paused: the enabling owner/admin no longer has the required Books and money permissions.' WHERE id=? AND workspace_id=? AND project_id=?`, [st.id, scope.workspaceId, scope.projectId]);
    log('warn', `realty sheet p${scope.projectId} paused because the enabling admin no longer has access`);
    return { skipped: 'authorization' };
  }
  if (!force && st.next_try_at && new Date(st.next_try_at) > now) return { skipped: 'backoff' };
  if (!force && inQuiet(now, DEFAULT_QUIET)) return { skipped: 'quiet' };
  try {
    await requireRealtyBook(scope);
    const client = clientFor(scope.workspaceId);
    const [file, sig] = await Promise.all([client.version(st.spreadsheet_id), appSignature(scope)]);
    const due = force || String(file.version) !== String(st.last_version) || sig !== String(st.app_sig || '') || !st.last_full_at || now - new Date(st.last_full_at) >= REALTY_FULL_EVERY_MS;
    if (!due) return { skipped: 'unchanged' };
    const out = await syncPass(scope, st, log);
    const latest = await client.version(st.spreadsheet_id);
    const appSig = await appSignature(scope);
    const resultSummary = JSON.stringify({ checked_tabs: out.checked_tabs, rows: out.rows, pulled: out.pulled, pushed: out.pushed, conflicts: out.conflicts, held: out.held, missing_keys: out.missing_keys });
    const stable = String(latest.version || '') === String(file.version || '') && appSig === sig;
    await q(`UPDATE books_realty_sync_settings SET last_version=?,app_sig=?,last_pull_at=?,last_full_at=?,last_push_at=?,backoff_s=0,next_try_at=NULL,last_error='',last_result=? WHERE id=? AND workspace_id=? AND project_id=?`,
      [String(stable ? latest.version : file.version || ''), stable ? appSig : sig, now, now, out.pushed ? now : st.last_push_at, resultSummary, st.id, scope.workspaceId, scope.projectId]);
    return out;
  } catch (e) {
    if (!e.sheets && !e.crm) throw e;
    const backoff = nextBackoff(Number(st.backoff_s) || 0, e.retryAfterS);
    await q('UPDATE books_realty_sync_settings SET backoff_s=?,next_try_at=?,last_error=? WHERE id=? AND workspace_id=? AND project_id=?', [backoff, new Date(now.getTime() + backoff * 1000), String(e.message || e).slice(0, 500), st.id, scope.workspaceId, scope.projectId]);
    log('warn', `realty sheet p${scope.projectId} backing off ${backoff}s (${e.status || e.statusCode || 'error'})`);
    return { error: e.message, backoff_s: backoff };
  }
}

export const enqueueRealtySync = (scope) => enqueue(REALTY_SHEET_JOB, { key: `realty-sheet:${scope.projectId}`, projectId: scope.projectId }, { workspaceId: scope.workspaceId, dedupe: true });
export async function ensureRealtySheetJobs() {
  if (disabledGlobally()) return 0;
  const rows = await q(`SELECT s.workspace_id,s.project_id FROM books_realty_sync_settings s
    JOIN workspaces w ON w.id=s.workspace_id
    WHERE s.enabled=1 AND (s.next_try_at IS NULL OR s.next_try_at<=NOW(3))`).catch(() => []);
  for (const row of rows) await enqueueRealtySync({ workspaceId: row.workspace_id, projectId: row.project_id }).catch(() => null);
  return rows.length;
}
export async function runRealtySync(scope, opts = {}) {
  const locked = await withAdvisoryLock(`realty-sheet:${scope.projectId}`, () => syncRealtyProject(scope, opts), { waitSeconds: opts.wait ? 30 : 0 });
  return locked.acquired ? locked.value : { skipped: 'busy' };
}
export async function syncRealtyNow(scope) {
  const result = await runRealtySync(scope, { force: true, wait: true });
  if (result.skipped === 'disabled') fail(409, 'Realty Books sheet sync is off. Run a dry run and enable it first.');
  if (result.skipped === 'busy') fail(409, 'A Realty Books sync is running; try again shortly.');
  if (result.error) fail(502, `Google Sheets: ${result.error}`);
  return result;
}
registerJob(REALTY_SHEET_JOB, async (job, { log = () => {} } = {}) => {
  const scope = { workspaceId: job.workspace_id, projectId: Number(job.payload.projectId), userId: null };
  return { done: true, result: await runRealtySync(scope, { log }) };
});
