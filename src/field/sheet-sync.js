// Two-way sync between the Acme Roofing "Roofing Books" Google Sheet and Jobs (migration 114).
// This sheet is job money (Repair Price, costing, A/P, A/R), not the Books ledger. books_settings.accounting_basis
// does not change a cell here: the sheet has no cash/accrual column, and a pull still does not reassign contacts.
// Spec: docs/superpowers/specs/2026-10-02-jobs-camera-design.md rev 2 ("Sync"); plan + Tally coexistence: docs/field/sheet-sync.md.
//
// Sheet -> app (pull): on the jobs tick (every minute) one Drive `version` call says whether the sheet changed; only then
// (or every 15 minutes as a backstop) the mapped tabs are read with one values.batchGet and diffed row by row.
// App -> app (push): job, cost, A/P and A/R writes queue a field_sync_outbox row in their own transaction
// (src/field/sync-outbox.js); drainOutbox() re-reads the sheet, writes only the cells the app changed, reads them back.
//
// Rules (the same on both sides):
// - Columns are found BY HEADER NAME (src/field/import.js aliases = Tally's sheet-map.json). Formula columns (GP$, GM%,
//   Variance, Commission, Sales Velocity) are never mapped, so never written.
// - A sheet row is found by its Job ID (Master List) or by its last agreed values (Costing, A/P, A/R), always on a fresh
//   read. Row numbers are never an identity.
// - Three-way merge per cell against field_sync_links.base (the last values both sides agreed on): only the side that
//   changed a cell moves it. Both changed it to different values = conflict: RankHub is the main record (spec approach
//   A), its value is written back and the sheet's value goes into the Job Log.
// - Never delete a sheet row. A job deleted in the app becomes Status "Canceled"; a deleted cost or A/P line keeps its
//   row with its amounts zeroed and its text prefixed "VOID". A row removed from the sheet never deletes app data.
// - Appends follow Tally's row rule and wait out Tally's cron minutes (quiet window); every write is read back and a
//   mismatch is put on hold (red banner), never retried blindly.
// - Logs carry counts and Job IDs only: never names, phones, emails or cell values.
import { q, one, withAdvisoryLock } from '../db.js';
import { tx, fail } from '../crm/store.js';
import * as books from '../books/hooks.js'; // Books P2: a sheet edit restates the line's entry
import { registerJob, enqueue } from '../jobs.js';
import { sheetsClient, quoteTab, colLetter } from '../integrations/sheets.js';
import { createJob, moveJobIn, insertCost, insertAp, insertAr, writeLog, centsOf, dateOf, fmtDate, money, squaresOf, STATUSES, TYPES, LABELS, listStatuses, releasePickedBid, bidReleasedSaid } from './store.js';
import { TABS, repairMaster, arLine, AR_MARK } from './import.js';
import { queueSync, onQueued } from './sync-outbox.js';
// sheet-dropdowns (migration 146): the sheet's dropdown rules, mirrored into the forms, the store and the push.
import { LIST_FIELDS, HOLD_FIELDS, LIST_LABELS, rulesOfGrid, listsOfTab, parseLists, listOf, offList, clean, APP_TYPES } from './sheet-lists.js';
import { notTrashed } from './boards.js';

export const SHEET_SYNC_JOB = 'field/sheet-sync';
export const DEFAULT_QUIET = '0-4,15-19,30-34,45-49'; // Tally's VPS cron runs */15; appends wait these minutes out
export const FULL_EVERY_MS = 15 * 60 * 1000;
const MIN_BACKOFF_S = 60;
const MAX_BACKOFF_S = 3600;
export const TAB_KEYS = ['master', 'costing', 'ap', 'ar'];
export const TAB_NAMES = { master: 'Master List', costing: 'Job Costing', ap: 'Accounts Payable', ar: 'Accounts Receivable' };
// How a tab title is recognized when the owner pastes the URL (Tally's title_contains).
const TITLE_HINT = { master: 'master list', costing: 'job costing', ap: 'payable', ar: 'receivable' };
// Header rows are found by these headers being on the same row (Tally's anchors).
const ANCHORS = { master: ['job_code', 'customer_name'], costing: ['job_code', 'materials'], ap: ['job_code', 'supplier'], ar: ['job_code', 'balance'] };
export const MODES = { master: ['off', 'pull', 'push', 'both'], costing: ['off', 'pull', 'push', 'both'], ap: ['off', 'pull', 'push', 'both'], ar: ['off', 'pull'] };
const DEFAULT_MODES = { master: 'both', costing: 'both', ap: 'both', ar: 'pull' };

// ---- runtime configuration (tests inject a fake HTTP layer; the inline drain is off under NODE_ENV=test) ----
const cfg = { http: undefined, inline: process.env.NODE_ENV !== 'test', now: () => new Date() };
export function configureSheetSync(o = {}) { Object.assign(cfg, o); }
const disabledGlobally = () => process.env.SHEET_SYNC_DISABLED === '1';
const clientFor = workspaceId => sheetsClient({ workspaceId, ...(cfg.http ? { http: cfg.http } : {}), ...(cfg.token ? { token: cfg.token } : {}) });

// ---- field kinds: canonical text both sides compare (sheet formatted value <-> app column) ----
// master fields synced both ways. customer_* are written on append and again when the job's contact changes (the
// Master List row follows the customer picked in RankHub). A sheet edit of those cells still does not reassign the
// contact: one contact is shared by many jobs, so a cell never renames them.
const MASTER = {
  company: { kind: 'text', col: 'company', max: 80 }, status: { kind: 'status', col: 'status' }, type: { kind: 'type', col: 'type' },
  address: { kind: 'text', col: 'address', max: 255 }, lead_source: { kind: 'text', col: 'lead_source', max: 60 }, sales_rep: { kind: 'text', col: 'sales_rep', max: 80 },
  squares: { kind: 'squares', col: 'squares' }, description: { kind: 'text', col: 'description', max: 5000 }, price: { kind: 'money', col: 'price_cents' },
  crew: { kind: 'text', col: 'crew', max: 120 },
  date_received: { kind: 'date', col: 'date_received' }, date_completed: { kind: 'date', col: 'date_completed' }, date_sales: { kind: 'date', col: 'date_sales' },
  date_contract: { kind: 'date', col: 'date_contract' }, date_permit_app: { kind: 'date', col: 'date_permit_app' }, date_material_del: { kind: 'date', col: 'date_material_del' },
  date_build_start: { kind: 'date', col: 'date_build_start' }, date_build_end: { kind: 'date', col: 'date_build_end' },
};
const CUSTOMER = ['customer_name', 'customer_phone', 'customer_email'];
const LINE_FIELDS = {
  costing: { cost_date: { kind: 'date', col: 'cost_date' }, revenue: { kind: 'money', col: 'revenue_cents' }, materials: { kind: 'money', col: 'materials_cents' }, sub_labor: { kind: 'money', col: 'sub_labor_cents' }, employee_labor: { kind: 'money', col: 'employee_labor_cents' }, materials_text: { kind: 'text', col: 'materials_text', max: 5000 } },
  ap: { invoice_no: { kind: 'text', col: 'invoice_no', max: 60 }, supplier: { kind: 'text', col: 'supplier', max: 120 }, invoice_date: { kind: 'date', col: 'invoice_date' }, amount: { kind: 'money', col: 'amount_cents' } },
};
const LINE_TABLE = { costing: 'field_costs', ap: 'field_ap', ar: 'field_ar' };
const ENTITY_TAB = { job: 'master', cost: 'costing', ap: 'ap', ar: 'ar' };
const TAB_LABEL = { master: 'Master List', costing: 'Job Costing', ap: 'Accounts Payable', ar: 'Accounts Receivable' };
const VOID_TEXT = { costing: 'materials_text', ap: 'supplier' };

const BAD = '!'; // a canonical value starting with this is a cell the app cannot read (kept as text, never applied)
const tryOr = (fn, raw) => { try { return fn(); } catch (e) { if (!e.crm) throw e; return BAD + String(raw).slice(0, 120); } };
const canonStatus = (raw, labels) => {
  const s = String(raw).trim().toLowerCase();
  const hit = labels.find(x => x.toLowerCase() === (s === 'cancelled' ? 'canceled' : s));
  return hit || BAD + String(raw).slice(0, 60);
};
// Sheet cell (formatted, as the sheet shows it) -> canonical text. types: the Type labels in force (TYPES plus the
// sheet's own Type dropdown, sheet-dropdowns), so a sheet value such as "Warranty" is readable.
export function canonSheet(kind, raw, labels = STATUSES, types = TYPES) {
  const v = String(raw ?? '').trim();
  if (!v) return '';
  if (kind === 'money') return tryOr(() => { const c = centsOf(v.replace(/^\((.*)\)$/, '$1')); return c == null ? '' : String(c); }, v);
  if (kind === 'date') return tryOr(() => dateOf(v.replace(/\s+\d{1,2}:\d{2}(:\d{2})?$/, '')) || '', v);
  if (kind === 'squares') return tryOr(() => { const n = squaresOf(v); return n == null ? '' : String(n); }, v);
  if (kind === 'status') return canonStatus(v, labels);
  if (kind === 'type') return types.find(x => x.toLowerCase() === v.toLowerCase()) || BAD + v.slice(0, 60);
  return v;
}
// The Type labels in force for a project: the sheet's Type dropdown (its spelling wins) plus the app's TYPES. Same
// order as store.typeLabels, so a sheet cell and the stored value agree on one spelling. APP_TYPES (Concierge Plan A):
// a pushed "Concierge" cell reads back as itself, so the push's verify and the next pull never call it bad.
export const typeLabelsOf = lists => clean([...(listOf(lists, 'master', 'type')?.values || []), ...TYPES, ...APP_TYPES]);
// App column value -> canonical text.
export function canonApp(kind, value) {
  if (value == null || value === '') return '';
  if (kind === 'money') return String(Number(value));
  if (kind === 'date') return fmtDate(value) || '';
  if (kind === 'squares') return String(Number(value));
  return String(value).trim();
}
// Canonical -> what is typed into the sheet (USER_ENTERED). Text that would parse as a formula gets a leading quote.
export function sheetCell(kind, c) {
  if (c === '' || c == null) return '';
  if (kind === 'money') return (Number(c) / 100).toFixed(2);
  if (kind === 'date') { const [y, m, d] = String(c).split('-'); return `${Number(m)}/${Number(d)}/${y}`; }
  const s = String(c);
  return /^[=+\-@]/.test(s) ? `'${s}` : s;
}
// Canonical -> app column value (pull). Throws a CrmError for an unreadable cell.
function appValue(spec, c) {
  if (c.startsWith(BAD)) fail(400, `${spec.label || 'Value'} in the sheet is not readable`);
  if (spec.kind === 'money') return c === '' ? null : Number(c);
  if (spec.kind === 'squares') return c === '' ? null : Number(c);
  if (spec.kind === 'date') return c || null;
  if (spec.kind === 'text' && c.length > spec.max) fail(400, `${spec.label || 'Text'} is too long`);
  return c;
}
const showCanon = (kind, c) => (c === '' ? '(blank)' : kind === 'money' && !c.startsWith(BAD) ? money(Number(c)) : c.startsWith(BAD) ? c.slice(1) : c);
// BUG-046 (r11-jobs): the app now shows 'Date Received'; sync reports and log lines keep the Roofing Books' own header words.
const sheetWord = col => (col === 'date_received' ? 'Date Recieved' : LABELS[col]); // read lazily (store.js import cycle)
const labelOf = (tab, f) => (tab === 'master' ? (sheetWord(MASTER[f]?.col) || TABS.master.cols[f]?.[0] || f) : TABS[tab].cols[f]?.[0] || f);
export const squash = x => String(x ?? '').replace(/\s+/g, '').toLowerCase();
const JOB_ROW = /^\s*\d{2,4}\s*-/;
const nameKey = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// ---- settings ----
export function parseSheetUrl(input) {
  const s = String(input || '').trim();
  const m = s.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,128})/);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{20,128}$/.test(s)) return s;
  fail(400, 'Paste the Google Sheet link (https://docs.google.com/spreadsheets/d/...) or its id');
}
export function parseQuiet(spec = DEFAULT_QUIET) {
  const set = new Set();
  for (const part of String(spec).split(',').map(x => x.trim()).filter(Boolean)) {
    const m = part.match(/^(\d{1,2})(?:-(\d{1,2}))?$/);
    if (!m) fail(400, 'Quiet minutes look like 0-4,15-19,30-34,45-49');
    const a = Number(m[1]); const b = m[2] === undefined ? a : Number(m[2]);
    if (a > 59 || b > 59 || b < a) fail(400, 'Quiet minutes must be 0-59, low to high');
    for (let i = a; i <= b; i++) set.add(i);
  }
  return set;
}
export const inQuiet = (date, spec) => parseQuiet(spec).has(date.getUTCMinutes());
export function nextBackoff(prevS, retryAfterS = 0) {
  const base = prevS ? Math.min(prevS * 2, MAX_BACKOFF_S) : MIN_BACKOFF_S;
  return Math.min(MAX_BACKOFF_S, Math.max(base, Number(retryAfterS) || 0));
}
function defaultMapping() {
  return { tabs: Object.fromEntries(TAB_KEYS.map(k => [k, { title: '', mode: DEFAULT_MODES[k] }])), quiet: DEFAULT_QUIET, available: [] };
}
function mappingOf(row) {
  const m = defaultMapping();
  if (!row?.mapping) return m;
  try {
    const j = typeof row.mapping === 'string' ? JSON.parse(row.mapping) : row.mapping;
    for (const k of TAB_KEYS) if (j.tabs?.[k]) m.tabs[k] = { title: String(j.tabs[k].title || ''), mode: MODES[k].includes(j.tabs[k].mode) ? j.tabs[k].mode : DEFAULT_MODES[k] };
    if (j.quiet !== undefined) m.quiet = String(j.quiet);
    if (Array.isArray(j.available)) m.available = j.available.map(String).slice(0, 60);
  } catch { /* a broken mapping falls back to defaults; the owner re-saves it */ }
  return m;
}
const pulls = (m, tab) => ['pull', 'both'].includes(m.tabs[tab]?.mode) && m.tabs[tab]?.title;
const pushes = (m, tab) => ['push', 'both'].includes(m.tabs[tab]?.mode) && m.tabs[tab]?.title;
async function settingsRow(scope) {
  return one('SELECT * FROM field_sync_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
}
async function setResult(id, patch) {
  const cols = Object.keys(patch);
  if (cols.length) await q(`UPDATE field_sync_settings SET ${cols.map(c => `${c}=?`).join(', ')} WHERE id=?`, [...cols.map(c => patch[c]), id]);
}

// Save the sheet link and the tab mapping (owner/admin; the route guards it). Any change turns sync off until a new
// dry run passes and the owner enables it again. A new sheet forgets the old sheet's row links.
export async function saveSettings(scope, input, { http } = {}) {
  const row = await settingsRow(scope);
  const m = mappingOf(row);
  const sheetId = input.sheet_url !== undefined && String(input.sheet_url).trim() !== '' ? parseSheetUrl(input.sheet_url) : (row?.spreadsheet_id || '');
  if (!sheetId) fail(400, 'Paste the Google Sheet link first');
  const changedSheet = sheetId !== (row?.spreadsheet_id || '');
  if (input.quiet !== undefined) { parseQuiet(input.quiet); m.quiet = String(input.quiet).trim() || DEFAULT_QUIET; }
  for (const k of TAB_KEYS) {
    if (input[`title_${k}`] !== undefined) m.tabs[k].title = String(input[`title_${k}`]).trim().slice(0, 100);
    if (input[`mode_${k}`] !== undefined) {
      if (!MODES[k].includes(String(input[`mode_${k}`]))) fail(400, `${TAB_NAMES[k]} mode must be one of: ${MODES[k].join(', ')}`);
      m.tabs[k].mode = String(input[`mode_${k}`]);
    }
  }
  let note = '';
  // Fill blank tab titles from the sheet's own tab list (one free metadata read).
  if (changedSheet || TAB_KEYS.some(k => !m.tabs[k].title) || input.refresh_tabs) {
    try {
      const meta = await sheetsClient({ workspaceId: scope.workspaceId, ...((http || cfg.http) ? { http: http || cfg.http } : {}), ...(cfg.token ? { token: cfg.token } : {}) }).tabs(sheetId);
      m.available = meta.tabs.slice(0, 60);
      for (const k of TAB_KEYS) {
        if (changedSheet || !m.tabs[k].title || !m.available.includes(m.tabs[k].title)) m.tabs[k].title = m.available.find(t => t.toLowerCase().includes(TITLE_HINT[k])) || '';
      }
    } catch (e) {
      if (!e.sheets) throw e;
      note = `Saved, but the sheet could not be opened: ${e.message}`;
    }
  }
  for (const k of TAB_KEYS) if (m.tabs[k].title && m.available.length && !m.available.includes(m.tabs[k].title)) fail(400, `The sheet has no tab named "${m.tabs[k].title}"`);
  const json = JSON.stringify(m);
  await tx(async db => {
    await db.run(`INSERT INTO field_sync_settings (workspace_id, project_id, spreadsheet_id, mapping, enabled, mapping_updated_at, updated_by, last_version)
      VALUES (?,?,?,?,0,NOW(3),?, '') ON DUPLICATE KEY UPDATE spreadsheet_id=VALUES(spreadsheet_id), mapping=VALUES(mapping), enabled=0,
      mapping_updated_at=NOW(3), updated_by=VALUES(updated_by), last_version='', dry_run_at=NULL, dry_run_summary=''`,
    [scope.workspaceId, scope.projectId, sheetId, json, scope.userId ?? null]);
    if (changedSheet) await db.run('DELETE FROM field_sync_links WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  });
  return { spreadsheet_id: sheetId, mapping: m, note };
}

export async function enableSync(scope, input = {}) {
  const row = await settingsRow(scope);
  if (!row?.spreadsheet_id) fail(400, 'Save the sheet link first');
  const m = mappingOf(row);
  if (!m.tabs.master.title) fail(400, 'Pick the Master List tab first');
  if (!row.dry_run_at || (row.mapping_updated_at && new Date(row.dry_run_at) < new Date(row.mapping_updated_at))) fail(409, 'Run the dry run first (after the last mapping change), read it, then enable.');
  await q("UPDATE field_sync_settings SET enabled=1, last_version='', next_try_at=NULL, backoff_s=0, last_error='', updated_by=? WHERE id=?", [scope.userId ?? null, row.id]);
  let queued = 0;
  if (input.push_existing === '1' || input.push_existing === true) queued = await queueAppOnlyJobs(scope, row);
  await enqueueSync(scope).catch(() => null);
  return { enabled: true, queued };
}
export async function disableSync(scope) {
  const r = await q('UPDATE field_sync_settings SET enabled=0, updated_by=? WHERE workspace_id=? AND project_id=?', [scope.userId ?? null, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Sheet sync is not set up for this project');
  return { enabled: false };
}
// Jobs that exist only in the app (no link, not trashed or archived) -> outbox upserts, so they get appended.
async function queueAppOnlyJobs(scope) {
  return tx(async db => {
    const rows = await db.all(`SELECT j.id FROM field_jobs j LEFT JOIN field_sync_links l ON l.project_id=j.project_id AND l.tab='master' AND l.entity_id=j.id
      WHERE j.workspace_id=? AND j.project_id=? AND j.deleted_at IS NULL AND j.archived_at IS NULL AND l.id IS NULL ORDER BY j.id LIMIT 2000`, [scope.workspaceId, scope.projectId]);
    for (const r of rows) await queueSync(db, scope, 'job', r.id, { source: 'app' });
    return rows.length;
  });
}

// ---- reading the book ----
const normH = s => String(s || '').replace(/^﻿/, '').toLowerCase().replace(/[^a-z0-9$#]/g, '');
// rows (2-D formatted values) -> { header (0-based row index), cols { field: colIdx }, records [{ row (1-based), code, raw, canon }] }
export function parseTab(tab, rows, labels = STATUSES, types = TYPES) {
  const spec = TABS[tab];
  const fieldOf = h => Object.keys(spec.cols).find(k => spec.cols[k].some(a => normH(a) === normH(h)));
  let header = -1; let cols = {};
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const c = {};
    rows[i].forEach((h, j) => { const f = fieldOf(h); if (f && c[f] === undefined) c[f] = j; });
    if (ANCHORS[tab].every(a => c[a] !== undefined)) { header = i; cols = c; break; }
  }
  if (header < 0) fail(400, `The ${TAB_LABEL[tab]} tab has no header row with ${ANCHORS[tab].map(a => `"${spec.cols[a][0]}"`).join(' and ')}`);
  const kinds = tab === 'master' ? MASTER : LINE_FIELDS[tab] || {};
  const records = [];
  for (let i = header + 1; i < rows.length; i++) {
    const r = rows[i];
    const raw = Object.fromEntries(Object.entries(cols).map(([f, j]) => [f, String(r[j] ?? '').trim()]));
    if (!Object.values(raw).some(Boolean)) continue;
    const canon = {};
    for (const f of Object.keys(raw)) if (kinds[f]) canon[f] = canonSheet(kinds[f].kind, raw[f], labels, types);
    if (tab === 'ar') for (const f of Object.keys(raw)) canon[f] = raw[f];
    records.push({ row: i + 1, code: raw.job_code || '', raw, canon });
  }
  return { header, cols, records, width: Math.max(0, ...rows.slice(header, header + 1).map(r => r.length)) };
}
// Tally's append rule: the row after the last row whose key looks like a Job ID, skipping rows that already carry a
// key or a customer name (pre-filled junk rows stay untouched). Returns a 1-based row number.
export function nextFreeRow(tab, rows, parsed, taken = new Set()) {
  const key = parsed.cols.job_code;
  let last = parsed.header;
  for (let i = parsed.header + 1; i < rows.length; i++) if (/^\d\d-\d+/.test(String(rows[i][key] ?? '').trim())) last = i;
  let t = last + 1;
  const busy = i => {
    const r = rows[i] || [];
    if (String(r[key] ?? '').trim()) return true;
    if (tab === 'master' && parsed.cols.customer_name !== undefined && String(r[parsed.cols.customer_name] ?? '').trim()) return true;
    return taken.has(i + 1);
  };
  while (busy(t)) t++;
  return t + 1;
}

// ---- links ----
const parseBase = b => { if (!b) return {}; try { return typeof b === 'string' ? JSON.parse(b) : b; } catch { return {}; } };
async function loadLinks(db, scope, tab) {
  const rows = await db.all('SELECT * FROM field_sync_links WHERE workspace_id=? AND project_id=? AND tab=?', [scope.workspaceId, scope.projectId, tab]);
  return rows.map(r => ({ ...r, base: parseBase(r.base) }));
}
async function saveLink(db, scope, tab, l) {
  await db.run(`INSERT INTO field_sync_links (workspace_id, project_id, tab, entity_id, job_id, sheet_key, row_hint, base, state, note, last_writer, last_synced_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,NOW(3)) ON DUPLICATE KEY UPDATE job_id=VALUES(job_id), sheet_key=VALUES(sheet_key), row_hint=VALUES(row_hint), base=VALUES(base),
    state=VALUES(state), note=VALUES(note), last_writer=VALUES(last_writer), last_synced_at=NOW(3)`,
  [scope.workspaceId, scope.projectId, tab, l.entity_id, l.job_id ?? null, String(l.sheet_key || '').slice(0, 80), l.row_hint ?? null, JSON.stringify(l.base || {}), l.state || 'ok', String(l.note || '').slice(0, 255), l.last_writer || '']);
}
const sameCanon = (a, b, fields) => fields.every(f => (a[f] ?? '') === (b[f] ?? ''));

// App line -> canonical values in the sheet's shape.
function lineCanon(tab, r) {
  if (tab === 'ar') return { invoice_date: fmtDate(r.invoice_date) || '', amount_cents: String(Number(r.amount_cents ?? 0)), paid_cents: String(Number(r.paid_cents ?? 0)) };
  return Object.fromEntries(Object.entries(LINE_FIELDS[tab]).map(([f, s]) => [f, canonApp(s.kind, r[s.col])]));
}
// A/R sheet row -> the same derived shape (billed, paid, date), or null when the row carries no money.
function arCanon(rec) {
  try { const l = arLine(rec.raw); return { invoice_date: l.invoice_date || '', amount_cents: String(l.amount_cents), paid_cents: String(l.paid_cents), line: l }; } catch (e) { if (!e.crm) throw e; return null; }
}
// The CSV importer (src/field/import.js) never stores a blank Supplier: a job-linked A/P row with no Supplier is saved as
// "Unknown supplier" (and a company expense may take the Job ID cell). So when the sheet row's Supplier is blank, an
// unlinked import-created line carrying that substitute is the same line; every other field must still match exactly.
const IMPORT_SUPPLIER = 'Unknown supplier';
export function adoptCanon(tab, r, rec) {
  const c = lineCanon(tab, r);
  if (tab !== 'ap' || r.source !== 'import' || (rec.cmp.supplier ?? '') !== '' || !c.supplier) return c;
  const code = squash(rec.raw?.job_code);
  return c.supplier === IMPORT_SUPPLIER || (code && squash(c.supplier) === code) ? { ...c, supplier: '' } : c;
}
const lineFields = tab => (tab === 'ar' ? ['invoice_date', 'amount_cents', 'paid_cents'] : Object.keys(LINE_FIELDS[tab]));
const pickF = (o, fields) => Object.fromEntries(fields.map(f => [f, o[f] ?? '']));

// Pair a job's sheet rows with its links: identical values first (same line, unchanged), then same row as last time
// (the line was edited in the sheet). Returns { pairs [{rec, link, edited}], freeRecs, freeLinks }.
export function matchLines(recs, links, fields) {
  const free = new Set(recs);
  const pairs = [];
  const left = [];
  for (const l of links) {
    const exact = [...free].filter(r => sameCanon(r.cmp, l.base, fields));
    const pick = exact.find(r => r.row === l.row_hint) || exact[0];
    if (pick) { free.delete(pick); pairs.push({ rec: pick, link: l, edited: false }); } else left.push(l);
  }
  const freeLinks = [];
  for (const l of left) {
    const at = [...free].find(r => r.row === l.row_hint);
    if (at) { free.delete(at); pairs.push({ rec: at, link: l, edited: true }); } else freeLinks.push(l);
  }
  return { pairs, freeRecs: [...free], freeLinks };
}

// ---- pull (sheet -> app) ----
// book: { master: parsed, costing: parsed, ... } for the pulled tabs. write=false runs every write in a transaction
// and rolls it back (dry run). Returns a report (counts, per-row results); cell values appear only in the report the
// owner sees, never in a log line.
async function applyPull(scope, book, { write = true, labels = STATUSES, types = TYPES } = {}) {
  const rep = { created: [], updated: [], linked: [], conflicts: [], notes: [], rejected: [], gone: [], duplicates: [], app_dirty: 0, lines: {} };
  const body = async (db) => {
    for (const k of Object.keys(rep)) if (Array.isArray(rep[k])) rep[k].length = 0;
    rep.app_dirty = 0; rep.lines = {};
    if (book.master) await pullMaster(db, scope, book.master, rep, labels, types);
    for (const tab of ['costing', 'ap', 'ar']) if (book[tab]) await pullLines(db, scope, tab, book[tab], rep);
    if (!write) throw Object.assign(new Error('preview'), { preview: true });
  };
  for (let i = 1; ; i++) {
    try { await tx(body); break; } catch (e) {
      if (e.preview) break;
      if (i < 3 && (e.errno === 1213 || e.errno === 1205)) continue;
      throw e;
    }
  }
  return rep;
}

async function jobsByCode(db, scope) {
  const rows = await db.all(`SELECT j.*, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE j.workspace_id=? AND j.project_id=?`, [scope.workspaceId, scope.projectId]);
  const byCode = new Map(); const byId = new Map();
  for (const r of rows) { byId.set(Number(r.id), r); const k = squash(r.job_code); if (!byCode.has(k)) byCode.set(k, r); }
  return { byCode, byId };
}
const appCanonJob = (job, f) => canonApp(MASTER[f].kind, job[MASTER[f].col]);

// First link between an existing app job and its sheet row: a non-blank sheet cell wins (the sheet is where the
// newest edits were made since the import), a blank sheet cell is filled from the app. The base says so: for a
// sheet-wins field base = the app value (so the sheet "changed"), for an app-fills field base = '' (so the app did).
// An unreadable sheet cell gets no base, so the merge records it (and notes it once).
function firstBase(job, rec) {
  const base = {};
  for (const f of Object.keys(MASTER)) {
    if (!(f in rec.canon)) continue;
    const s = rec.canon[f]; const a = appCanonJob(job, f);
    if (s.startsWith(BAD)) continue;
    base[f] = s === '' && a !== '' ? '' : a;
  }
  return base;
}
// An unreadable sheet cell ("TBD" in Repair Price) is never pulled and never overwritten by the app's own fallback:
// base keeps the sheet text under f and the app value seen at that moment under '~f'. The app changed the field only
// when its value moved away from that. Otherwise the app changed it when its value differs from the agreed base.
export function appChanged(f, a, base) {
  const b = base[f] ?? '';
  return b.startsWith(BAD) ? a !== (base[`~${f}`] ?? '') : a !== b;
}
// Three-way merge of one job row. Returns { toApp {field: canon}, newBase, conflicts [{f, s, a}], bad [{f, s}], appDirty }.
export function mergeJob(rec, base, appOf) {
  const toApp = {}; const newBase = { ...base }; const conflicts = []; const bad = []; let appDirty = false;
  for (const f of Object.keys(MASTER)) {
    if (!(f in rec.canon)) continue;
    const s = rec.canon[f]; const b = base[f] ?? ''; const a = appOf(f);
    if (s.startsWith(BAD)) {
      if (s !== b) { newBase[f] = s; newBase[`~${f}`] = a; bad.push({ f, s }); } else if (appChanged(f, a, base)) appDirty = true;
      continue;
    }
    if (s === b) { if (appChanged(f, a, base)) appDirty = true; continue; }
    const changed = appChanged(f, a, base);
    newBase[f] = s; delete newBase[`~${f}`];
    if (!changed) toApp[f] = s;
    else if (a !== s) { conflicts.push({ f, s, a }); appDirty = true; }
  }
  return { toApp, newBase, conflicts, bad, appDirty };
}

async function applyJobChanges(db, scope, job, toApp, rep) {
  const sets = []; const args = []; const words = []; const bad = [];
  let status = null;
  for (const [f, c] of Object.entries(toApp)) {
    const spec = { ...MASTER[f], label: labelOf('master', f) };
    if (c.startsWith(BAD)) { bad.push(`${spec.label} "${c.slice(1)}"`); continue; }
    if (f === 'status') { status = c; continue; }
    let v;
    try { v = appValue(spec, c); } catch (e) { if (!e.crm) throw e; bad.push(`${spec.label} (${e.message})`); continue; }
    sets.push(`${spec.col}=?`); args.push(v);
    words.push(`${spec.label}: ${showCanon(spec.kind, appCanonJob(job, f))} → ${showCanon(spec.kind, c)}`);
  }
  // The Master List column is Repair Price. A sheet edit of that cell is the job's price, same as typing it on
  // the job: a picked bid with another amount would keep winning on the job page after the cell had moved.
  if (Object.prototype.hasOwnProperty.call(toApp, 'price') && !String(toApp.price).startsWith(BAD)) {
    let next;
    try { next = appValue({ ...MASTER.price, label: labelOf('master', 'price') }, toApp.price); }
    catch (e) { if (!e.crm) throw e; next = undefined; }
    if (next !== undefined) for (const pick of await releasePickedBid(db, scope, job.id, next)) words.push(bidReleasedSaid(pick));
  }
  if (sets.length) {
    await db.run(`UPDATE field_jobs SET ${sets.join(', ')}, revision=revision+1, updated_by='sheet' WHERE id=?`, [...args, job.id]);
    await writeLog(db, scope, job.id, 'update_job', `From the Roofing Books: ${words.join('; ')}`, { source: 'sheet' });
  }
  if (status !== null && status !== (job.status || '')) {
    try {
      await db.run('SAVEPOINT st');
      if (status === '') {
        await db.run("UPDATE field_jobs SET status='', revision=revision+1, updated_by='sheet' WHERE id=?", [job.id]);
        await writeLog(db, scope, job.id, 'status', `From the Roofing Books: Status: ${job.status || '(blank)'} → (blank)`, { source: 'sheet' });
      } else await moveJobIn(db, scope, { job_id: job.id, status, expected_status: job.status || '', source: 'sheet' }, { said: `From the Roofing Books: Status: ${job.status || '(blank)'} → ${status}` });
      await db.run('RELEASE SAVEPOINT st');
    } catch (e) {
      await db.run('ROLLBACK TO SAVEPOINT st').catch(() => {});
      if (!e.crm) throw e;
      bad.push(`Status "${status}" (${e.message})`);
    }
  }
  if (bad.length) {
    await writeLog(db, scope, job.id, 'note', `The Roofing Books has values RankHub cannot use, left unchanged here: ${bad.join('; ')}`, { source: 'sheet' });
    rep.notes.push({ job_code: job.job_code, count: bad.length });
  }
  return sets.length + (status !== null ? 1 : 0);
}

async function pullMaster(db, scope, parsed, rep, labels, types = TYPES) {
  const links = await loadLinks(db, scope, 'master');
  const linkByJob = new Map(links.map(l => [Number(l.entity_id), l]));
  const { byCode, byId } = await jobsByCode(db, scope);
  const seen = new Set();
  for (const rec of parsed.records) {
    if (!JOB_ROW.test(rec.code)) continue;
    const key = squash(rec.code);
    if (seen.has(key)) { rep.duplicates.push({ row: rec.row, job_code: rec.code }); continue; }
    seen.add(key);
    let job = byCode.get(key);
    let link = job ? linkByJob.get(Number(job.id)) : links.find(l => l.sheet_key === key);
    if (!job && link) job = byId.get(Number(link.entity_id));
    await db.run('SAVEPOINT r');
    try {
      if (!job) {
        if (link) { await db.run('RELEASE SAVEPOINT r'); continue; } // purged in the app: its row became Canceled
        const fixed = repairMaster({ ...rec.raw }, types);
        // Mirror the sheet: a blank or unknown Status stays blank here (the board's "No status" column), never a guess.
        if (rec.canon.status !== undefined) fixed.v.status = rec.canon.status.startsWith(BAD) ? '' : rec.canon.status;
        const made = await createJob(db, scope, { ...fixed.v, source: 'sheet', said: `New job from the Roofing Books (Master List row ${rec.row})` }, { legacyCode: true });
        if (fixed.notes.length) await writeLog(db, scope, made.id, 'note', fixed.notes.join('; '), { source: 'sheet' });
        const base = {};
        for (const f of Object.keys(MASTER)) {
          if (!(f in rec.canon)) continue;
          base[f] = rec.canon[f];
          if (rec.canon[f].startsWith(BAD)) base[`~${f}`] = appCanonJob(made, f);
        }
        await saveLink(db, scope, 'master', { entity_id: made.id, job_id: made.id, sheet_key: key, row_hint: rec.row, base, last_writer: 'sheet' });
        rep.created.push({ row: rec.row, job_code: made.job_code });
        await db.run('RELEASE SAVEPOINT r');
        continue;
      }
      if (job.deleted_at) { await db.run('RELEASE SAVEPOINT r'); continue; } // in the trash: the drain wrote Canceled
      const fresh = await db.get('SELECT j.*, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE j.id=? FOR UPDATE', [job.id]);
      let base;
      if (!link) {
        // A Job ID both sides hold for different customers is two jobs, not one: never merge them.
        const sn = nameKey(rec.raw.customer_name); const an = nameKey(fresh.customer_name);
        if (sn && an && sn !== an) {
          await saveLink(db, scope, 'master', { entity_id: fresh.id, job_id: fresh.id, sheet_key: key, row_hint: rec.row, base: {}, state: 'collision', note: 'Same Job ID, different customer in the sheet', last_writer: '' });
          rep.conflicts.push({ job_code: fresh.job_code, field: 'Job ID', kind: 'collision' });
          await db.run('RELEASE SAVEPOINT r');
          continue;
        }
        base = firstBase(fresh, rec);
        rep.linked.push({ row: rec.row, job_code: fresh.job_code });
      } else if (link.state === 'collision') { await db.run('RELEASE SAVEPOINT r'); continue; }
      else base = link.base;
      const m = mergeJob(rec, base, f => appCanonJob(fresh, f));
      const changed = Object.keys(m.toApp).length ? await applyJobChanges(db, scope, fresh, m.toApp, rep) : 0;
      if (m.bad.length) {
        await writeLog(db, scope, fresh.id, 'note', `The Roofing Books has values RankHub cannot use, left as they are in both places: ${m.bad.map(b => `${labelOf('master', b.f)} "${b.s.slice(1)}"`).join('; ')}`, { source: 'sheet' });
        rep.notes.push({ job_code: fresh.job_code, count: m.bad.length });
      }
      if (changed) rep.updated.push({ row: rec.row, job_code: fresh.job_code, fields: Object.entries(m.toApp).map(([f, c]) => ({ field: labelOf('master', f), from: showCanon(MASTER[f].kind, appCanonJob(fresh, f)), to: showCanon(MASTER[f].kind, c) })) });
      for (const c of m.conflicts) {
        const spec = MASTER[c.f];
        await writeLog(db, scope, fresh.id, 'note', `Sheet sync conflict on ${labelOf('master', c.f)}: the Roofing Books had ${showCanon(spec.kind, c.s)}, RankHub kept ${showCanon(spec.kind, c.a)} (RankHub is the main record; the sheet gets RankHub's value)`, { source: 'sheet' });
        rep.conflicts.push({ job_code: fresh.job_code, field: labelOf('master', c.f), sheet: showCanon(spec.kind, c.s), app: showCanon(spec.kind, c.a) });
      }
      await saveLink(db, scope, 'master', { entity_id: fresh.id, job_id: fresh.id, sheet_key: key, row_hint: rec.row, base: m.newBase, last_writer: changed ? 'sheet' : (link?.last_writer || 'sheet') });
      // The app changed a cell the sheet did not (an edit that reached no outbox, e.g. a proposal signature): push it.
      if (m.appDirty) { rep.app_dirty++; await queueSync(db, scope, 'job', fresh.id, { source: 'app' }); }
      await db.run('RELEASE SAVEPOINT r');
    } catch (e) {
      await db.run('ROLLBACK TO SAVEPOINT r');
      if (!e.crm) throw e;
      rep.rejected.push({ tab: 'master', row: rec.row, job_code: rec.code, error: e.message });
    }
  }
  // Linked rows that left the sheet: the job stays; say so once.
  for (const l of links) {
    if (l.state !== 'ok' || seen.has(l.sheet_key)) continue;
    const job = byId.get(Number(l.entity_id));
    if (!job) continue;
    await saveLink(db, scope, 'master', { ...l, state: 'gone', note: 'Row is no longer in the Master List' });
    await writeLog(db, scope, job.id, 'note', `${job.job_code} is no longer in the Roofing Books Master List. The job stays in RankHub; sheet sync for it is paused until the row is back.`, { source: 'sheet' });
    rep.gone.push({ tab: 'master', job_code: job.job_code });
  }
  // A row that came back resumes.
  for (const l of links) if (l.state === 'gone' && seen.has(l.sheet_key)) await db.run("UPDATE field_sync_links SET state='ok', note='' WHERE id=?", [l.id]);
}

async function pullLines(db, scope, tab, parsed, rep) {
  const out = rep.lines[tab] = { created: 0, updated: 0, adopted: 0, gone: 0, no_job: 0, rejected: 0 };
  const fields = lineFields(tab);
  const cmpFields = tab === 'ar' ? fields : fields.filter(f => parsed.cols[f] !== undefined); // columns this sheet has
  const { byCode } = await jobsByCode(db, scope);
  const links = await loadLinks(db, scope, tab);
  const linksByJob = new Map();
  for (const l of links) { const k = Number(l.job_id); if (!linksByJob.has(k)) linksByJob.set(k, []); linksByJob.get(k).push(l); }
  const groups = new Map();
  for (const rec of parsed.records) {
    if (tab === 'ap' && !rec.raw.supplier && !rec.raw.amount && !rec.raw.invoice_date) continue;
    if (tab === 'costing' && !['revenue', 'materials', 'sub_labor', 'employee_labor'].some(f => rec.raw[f])) continue;
    if (tab === 'ar') { const c = arCanon(rec); if (!c) continue; rec.cmp = c; } else rec.cmp = rec.canon;
    const job = rec.code ? byCode.get(squash(rec.code)) : null;
    if (!job) { out.no_job++; continue; }
    if (!groups.has(job.id)) groups.set(job.id, { job, recs: [] });
    groups.get(job.id).recs.push(rec);
  }
  const touched = new Set();
  // Lines edited in RankHub and not pushed yet (store.editLine queues them): RankHub is the main record, so a sheet
  // edit of the same row waits; the drain writes RankHub's values over it and names the sheet's in the Job Log.
  const appEdited = new Set((await db.all("SELECT entity_id FROM field_sync_outbox WHERE workspace_id=? AND project_id=? AND entity=? AND state='pending' AND op='upsert' AND payload LIKE '%\"edit\"%'", [scope.workspaceId, scope.projectId, { costing: 'cost', ap: 'ap', ar: 'ar' }[tab]]).catch(() => [])).map(r => Number(r.entity_id)));
  for (const { job, recs } of groups.values()) {
    touched.add(Number(job.id));
    if (job.deleted_at || job.archived_at) continue;
    const jl = (linksByJob.get(Number(job.id)) || []);
    const { pairs, freeRecs, freeLinks } = matchLines(recs, jl, fields);
    for (const p of pairs) {
      if (p.link.state === 'void') continue; // deleted in the app: its VOID row is never turned back into a line
      if (p.edited && appEdited.has(Number(p.link.entity_id))) continue;
      if (p.edited) {
        await db.run('SAVEPOINT r');
        try {
          await updateLine(db, scope, tab, job, p.link.entity_id, p.rec);
          await saveLink(db, scope, tab, { ...p.link, row_hint: p.rec.row, base: pickF(p.rec.cmp, fields), state: 'ok', note: '', last_writer: 'sheet' });
          out.updated++;
          await db.run('RELEASE SAVEPOINT r');
        } catch (e) { await db.run('ROLLBACK TO SAVEPOINT r'); if (!e.crm) throw e; out.rejected++; rep.rejected.push({ tab, row: p.rec.row, job_code: job.job_code, error: e.message }); }
      } else if (p.link.row_hint !== p.rec.row || p.link.state !== 'ok') {
        await saveLink(db, scope, tab, { ...p.link, row_hint: p.rec.row, state: 'ok', note: '' });
      }
    }
    // Unlinked app lines identical to a sheet row are the same line (CSV import, or Tally wrote what the app queued).
    // Only lines of this job are candidates, so a sheet row is never adopted across jobs.
    let spare = [];
    if (freeRecs.length) {
      const linked = new Set(jl.map(l => Number(l.entity_id)));
      spare = (await db.all(`SELECT * FROM ${LINE_TABLE[tab]} WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY id`, [job.id, scope.workspaceId, scope.projectId])).filter(r => !linked.has(Number(r.id)));
    }
    for (const rec of freeRecs) {
      const i = spare.findIndex(r => sameCanon(adoptCanon(tab, r, rec), rec.cmp, cmpFields)); // first unused line, in id order
      if (i >= 0) {
        const [r] = spare.splice(i, 1);
        await saveLink(db, scope, tab, { entity_id: r.id, job_id: job.id, sheet_key: squash(job.job_code), row_hint: rec.row, base: pickF(rec.cmp, fields), last_writer: 'sheet' });
        out.adopted++;
        continue;
      }
      await db.run('SAVEPOINT r');
      try {
        const id = await insertLine(db, scope, tab, job, rec);
        await saveLink(db, scope, tab, { entity_id: id, job_id: job.id, sheet_key: squash(job.job_code), row_hint: rec.row, base: pickF(rec.cmp, fields), last_writer: 'sheet' });
        out.created++;
        await db.run('RELEASE SAVEPOINT r');
      } catch (e) { await db.run('ROLLBACK TO SAVEPOINT r'); if (!e.crm) throw e; out.rejected++; rep.rejected.push({ tab, row: rec.row, job_code: job.job_code, error: e.message }); }
    }
    for (const l of freeLinks) await markGone(db, scope, tab, job, l, out, rep);
  }
  // Jobs whose every row left this tab.
  for (const [jobId, jl] of linksByJob) {
    if (touched.has(jobId)) continue;
    const job = [...byCode.values()].find(j => Number(j.id) === jobId);
    if (!job || job.deleted_at) continue;
    for (const l of jl) await markGone(db, scope, tab, job, l, out, rep);
  }
}
async function markGone(db, scope, tab, job, l, out, rep) {
  if (l.state !== 'ok') return;
  await saveLink(db, scope, tab, { ...l, state: 'gone', note: `Row is no longer in ${TAB_LABEL[tab]}` });
  await writeLog(db, scope, job.id, 'note', `A ${TAB_LABEL[tab]} row of ${job.job_code} is no longer in the Roofing Books. The line stays in RankHub (line #${l.entity_id}).`, { source: 'sheet' });
  out.gone++;
  rep.gone.push({ tab, job_code: job.job_code });
}
async function insertLine(db, scope, tab, job, rec) {
  const said = `From the Roofing Books (${TAB_LABEL[tab]} row ${rec.row})`;
  if (tab === 'costing') return (await insertCost(db, scope, job, { ...rec.raw, source: 'sheet', said })).id;
  if (tab === 'ap') return (await insertAp(db, scope, job, { ...rec.raw, supplier: rec.raw.supplier || 'Unknown supplier', source: 'sheet', said })).id;
  const l = rec.cmp.line;
  return (await insertAr(db, scope, job, { invoice_no: l.invoice_no, invoice_date: l.invoice_date, amount: (l.amount_cents / 100).toFixed(2), paid: (l.paid_cents / 100).toFixed(2), source: 'sheet', said })).id;
}
async function updateLine(db, scope, tab, job, id, rec) {
  const row = await db.get(`SELECT * FROM ${LINE_TABLE[tab]} WHERE id=? AND job_id=? FOR UPDATE`, [id, job.id]);
  if (!row) fail(404, 'Line not found');
  let sets; let args;
  if (tab === 'ar') {
    const l = rec.cmp.line;
    sets = ['invoice_no=?', 'invoice_date=?', 'amount_cents=?', 'paid_cents=?']; args = [l.invoice_no, l.invoice_date, l.amount_cents, l.paid_cents];
  } else {
    sets = []; args = [];
    for (const [f, spec] of Object.entries(LINE_FIELDS[tab])) {
      if (!(f in rec.cmp)) continue;
      let v = appValue({ ...spec, label: labelOf(tab, f) }, rec.cmp[f]);
      if (tab === 'ap' && f === 'supplier' && !v) v = 'Unknown supplier';
      if (tab === 'ap' && f === 'amount' && v == null) fail(400, 'Amount Owed is required');
      sets.push(`${spec.col}=?`); args.push(v);
    }
  }
  if (!sets.length) return;
  await db.run(`UPDATE ${LINE_TABLE[tab]} SET ${sets.join(', ')} WHERE id=?`, [...args, id]);
  if (tab === 'costing') await books.costPosted(db, scope, id);
  else if (tab === 'ap') await books.billEntered(db, scope, id);
  else await books.arPosted(db, scope, id);
  await writeLog(db, scope, job.id, 'update_job', `From the Roofing Books: ${TAB_LABEL[tab]} line #${id} changed in row ${rec.row}`, { source: 'sheet' });
}

// ---- push (app -> sheet): drainOutbox ----
const a1 = (title, row, col) => `${quoteTab(title)}!${colLetter(col)}${row}`;
function jobAppCells(job) {
  const out = {};
  for (const f of Object.keys(MASTER)) out[f] = appCanonJob(job, f);
  return out;
}
// Plan the writes for one outbox row against a fresh read. Returns { outcome ('write'|'done'|'skip'|'hold'|'wait'),
// writes [{range, value}], verify [{tab,row,col,kind,canon}], link (saved on success), note, append {tab,row,code} }.
async function planJobOne(ctx, ob, { parsed, title, link, payload }) {
  const { scope, rows, taken, quiet, labels } = ctx;
  const job = await one(`SELECT j.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE j.id=? AND j.workspace_id=? AND j.project_id=?`, [ob.entity_id, scope.workspaceId, scope.projectId]);
  const code = job?.job_code || payload.job_code || link?.sheet_key || '';
  const rec = code ? parsed.records.find(r => JOB_ROW.test(r.code) && squash(r.code) === squash(code)) : null;
  if (link?.state === 'collision') return { outcome: 'hold', note: `Job ID ${code} is used by a different customer in the sheet; rename one of them` };
  // Deleted in the app (trash or permanent delete): the row stays and its Status becomes Canceled.
  if (!job || job.deleted_at || ob.op === 'void') {
    if (!rec) return { outcome: 'done', note: 'not in the sheet; nothing to cancel' };
    const col = parsed.cols.status;
    if (col === undefined) return { outcome: 'done', note: 'the Master List has no Status column' };
    const base = { ...(link?.base || {}), status: 'Canceled' };
    const l = { entity_id: ob.entity_id, job_id: job ? job.id : null, sheet_key: squash(code), row_hint: rec.row, base, state: job ? 'ok' : 'void', last_writer: 'app' };
    if (rec.canon.status === 'Canceled') return { outcome: 'done', link: l };
    return { outcome: 'write', writes: [{ range: a1(title, rec.row, col), value: 'Canceled' }], verify: [{ tab: 'master', row: rec.row, col, kind: 'status', canon: 'Canceled', code }], link: l, job, logLine: `Roofing Books: Status set to Canceled (job deleted in RankHub)` };
  }
  const app = jobAppCells(job);
  if (!rec) {
    if (link && link.state !== 'void') return { outcome: 'hold', note: `${code} is no longer in the Master List; not adding it back (add the row by hand, or remove the link by re-saving the mapping)` };
    if (quiet) return { outcome: 'wait', note: 'waiting for the quiet window (Tally writes on :00/:15/:30/:45)' };
    // sheet-dropdowns: never type a value the sheet's own strict dropdown rejects; hold it for the owner instead.
    for (const f of HOLD_FIELDS.master) { const bad = parsed.cols[f] !== undefined && offList(ctx.lists, 'master', f, app[f]); if (bad) return { outcome: 'hold', note: `${bad}; fix it in RankHub (or add it to the sheet's dropdown)` }; }
    const row = nextFreeRow('master', rows.master, parsed, taken.master);
    taken.master.add(row);
    const cells = { ...app, job_code: job.job_code, customer_name: job.customer_name || '', customer_phone: job.customer_phone || '', customer_email: job.customer_email || '' };
    const writes = []; const verify = [];
    for (const [f, col] of Object.entries(parsed.cols)) {
      const kind = MASTER[f]?.kind || 'text';
      const c = cells[f] ?? '';
      writes.push({ range: a1(title, row, col), value: sheetCell(kind, c) });
      verify.push({ tab: 'master', row, col, kind, canon: f === 'job_code' || CUSTOMER.includes(f) ? String(c).trim() : c, code: job.job_code });
    }
    const base = {};
    for (const f of Object.keys(MASTER)) if (parsed.cols[f] !== undefined) base[f] = app[f];
    return { outcome: 'write', writes, verify, append: { tab: 'master', row, code: job.job_code }, link: { entity_id: job.id, job_id: job.id, sheet_key: squash(job.job_code), row_hint: row, base, last_writer: 'app' }, job, logLine: `Roofing Books: added to the Master List (row ${row})` };
  }
  let base = link && link.state !== 'void' ? link.base : null;
  if (!base) {
    const sn = nameKey(rec.raw.customer_name); const an = nameKey(job.customer_name);
    if (sn && an && sn !== an) return { outcome: 'hold', note: `Job ID ${code} is used by a different customer in the sheet; rename one of them`, collision: { entity_id: job.id, job_id: job.id, sheet_key: squash(code), row_hint: rec.row } };
    base = firstBase(job, rec);
  }
  const writes = []; const verify = []; const newBase = { ...base }; const conflicts = [];
  for (const f of Object.keys(MASTER)) {
    const col = parsed.cols[f];
    if (col === undefined) continue;
    const a = app[f]; const b = base[f] ?? ''; const s = rec.canon[f];
    if (!appChanged(f, a, base)) continue;
    const bad = HOLD_FIELDS.master.includes(f) && offList(ctx.lists, 'master', f, a); // sheet-dropdowns: a strict dropdown's cell takes only its own values (Status excepted: the app's workflow)
    if (bad && s !== a) return { outcome: 'hold', note: `${bad}; fix it in RankHub (or add it to the sheet's dropdown)` };
    newBase[f] = a; delete newBase[`~${f}`];
    if (s === a) continue;
    if (s !== b) conflicts.push({ f, s, a });
    writes.push({ range: a1(title, rec.row, col), value: sheetCell(MASTER[f].kind, a) });
    verify.push({ tab: 'master', row: rec.row, col, kind: MASTER[f].kind, canon: a, code });
  }
  // The job's customer is not a MASTER field (a sheet edit must not reassign the contact). Push still writes the
  // name, phone and email onto this row when they differ, so picking a customer in RankHub shows up in the Books.
  if (String(job.customer_name || '').trim()) {
    for (const f of CUSTOMER) {
      const col = parsed.cols[f];
      if (col === undefined) continue;
      const app = String(job[f] || '').trim();
      const sheet = String(rec.raw[f] || '').trim();
      if (sameCustomerCell(f, app, sheet)) continue;
      writes.push({ range: a1(title, rec.row, col), value: sheetCell('text', app) });
      verify.push({ tab: 'master', row: rec.row, col, kind: 'text', canon: app, code });
    }
  }
  const l = { entity_id: job.id, job_id: job.id, sheet_key: squash(code), row_hint: rec.row, base: newBase, last_writer: 'app' };
  if (!writes.length) return { outcome: 'done', link: l };
  return { outcome: 'write', writes, verify, link: l, job, conflicts, logLine: null };
}
// Phone by digits and email by case, so a sheet that displays "(859) 555-0110" is not rewritten every pass.
function sameCustomerCell(f, app, sheet) {
  if (f === 'customer_phone') return app.replace(/\D/g, '') === sheet.replace(/\D/g, '');
  if (f === 'customer_email') return app.toLowerCase() === sheet.toLowerCase();
  return nameKey(app) === nameKey(sheet);
}

async function planLineOne(ctx, ob, tab, { parsed, title, link, payload }) {
  const { scope, rows, taken, quiet } = ctx;
  const fields = lineFields(tab);
  const line = ob.op === 'void' ? null : await one(`SELECT * FROM ${LINE_TABLE[tab]} WHERE id=? AND workspace_id=? AND project_id=?`, [ob.entity_id, scope.workspaceId, scope.projectId]);
  const jobId = line?.job_id ?? payload.job_id ?? link?.job_id;
  const job = jobId ? await one('SELECT id, job_code, deleted_at FROM field_jobs WHERE id=?', [jobId]) : null;
  const code = job?.job_code || payload.job_code || '';
  if (!code) return { outcome: 'done', note: 'the job is gone' };
  for (const r of parsed.records) r.cmp = r.canon;
  const recs = parsed.records.filter(r => squash(r.code) === squash(code));
  const links = (await q('SELECT * FROM field_sync_links WHERE workspace_id=? AND project_id=? AND tab=? AND job_id=?', [scope.workspaceId, scope.projectId, tab, jobId])).map(l => ({ ...l, base: parseBase(l.base) }));
  const { pairs, freeRecs } = matchLines(recs, links, fields);
  const mine = link ? pairs.find(p => Number(p.link.entity_id) === Number(ob.entity_id)) : null;
  if (!line) { // deleted in the app: keep the row, zero its money, mark its text VOID
    if (!link || link.state === 'void') return { outcome: 'done', note: 'never in the sheet' };
    if (!mine) return { outcome: 'done', note: 'row not found in the sheet; nothing to void', link: { ...link, state: 'void', note: 'deleted in RankHub; row not found' } };
    const textF = VOID_TEXT[tab];
    const day = new Date().toISOString().slice(0, 10);
    const voided = { ...mine.rec.cmp };
    for (const [f, s] of Object.entries(LINE_FIELDS[tab])) if (s.kind === 'money' && voided[f] !== '' && parsed.cols[f] !== undefined) voided[f] = '0';
    voided[textF] = `VOID (deleted in RankHub ${day}) ${mine.rec.cmp[textF] || ''}`.trim().slice(0, 120);
    const writes = []; const verify = [];
    for (const f of fields) {
      const col = parsed.cols[f];
      if (col === undefined || voided[f] === mine.rec.cmp[f]) continue;
      const kind = LINE_FIELDS[tab][f].kind;
      writes.push({ range: a1(title, mine.rec.row, col), value: sheetCell(kind, voided[f]) });
      verify.push({ tab, row: mine.rec.row, col, kind, canon: voided[f], code });
    }
    return { outcome: 'write', writes, verify, link: { ...link, row_hint: mine.rec.row, base: voided, state: 'void', note: 'deleted in RankHub', last_writer: 'app' }, job, logLine: `Roofing Books: ${TAB_LABEL[tab]} row ${mine.rec.row} marked VOID (line deleted in RankHub)` };
  }
  // A linked line edited in RankHub (store.editLine, 2026-10-08): payload.edit names the sheet fields it changed; those
  // cells of the line's row take RankHub's value (RankHub is the main record: a sheet value that also changed is
  // overwritten and named in the Job Log). Only the named fields move, so an import substitute ("Unknown supplier"
  // for a blank cell) is never pushed by an unrelated edit.
  if (link && link.state !== 'void' && mine && Array.isArray(payload.edit) && payload.edit.length) {
    const app = lineCanon(tab, line);
    const writes = []; const verify = []; const newBase = { ...link.base }; const over = [];
    for (const f of payload.edit) {
      const col = parsed.cols[f];
      if (col === undefined || !LINE_FIELDS[tab][f]) continue;
      const a = app[f] ?? ''; const s = mine.rec.cmp[f] ?? ''; const b = link.base[f] ?? '';
      newBase[f] = a;
      if (s === a) continue;
      const bad = (HOLD_FIELDS[tab] || []).includes(f) && offList(ctx.lists, tab, f, a); // sheet-dropdowns
      if (bad) return { outcome: 'hold', note: `${bad}; fix it in RankHub (or add it to the sheet's dropdown)` };
      if (s !== b) over.push(`${labelOf(tab, f)} (the sheet had ${s || '(blank)'})`);
      const kind = LINE_FIELDS[tab][f].kind;
      writes.push({ range: a1(title, mine.rec.row, col), value: sheetCell(kind, a) });
      verify.push({ tab, row: mine.rec.row, col, kind, canon: a, code });
    }
    const l = { ...link, row_hint: mine.rec.row, base: newBase, state: 'ok', note: '', last_writer: 'app' };
    if (!writes.length) return { outcome: 'done', link: l };
    return { outcome: 'write', writes, verify, link: l, job, logLine: `Roofing Books: ${TAB_LABEL[tab]} row ${mine.rec.row} updated from the edit in RankHub${over.length ? `; RankHub wrote over ${over.join(', ')} (RankHub is the main record)` : ''}` };
  }
  if (link && link.state !== 'void') return { outcome: 'done', note: mine ? '' : 'row not in the sheet', link: mine ? { ...link, row_hint: mine.rec.row } : undefined };
  // Only the columns this sheet has take part (an unmapped column would never read back equal).
  const full = lineCanon(tab, line);
  const canon = Object.fromEntries(fields.map(f => [f, parsed.cols[f] !== undefined ? full[f] : '']));
  const twin = freeRecs.find(r => sameCanon(r.cmp, canon, fields));
  const l = { entity_id: line.id, job_id: line.job_id, sheet_key: squash(code), base: canon, last_writer: 'app' };
  if (twin) return { outcome: 'done', link: { ...l, row_hint: twin.row, last_writer: 'sheet' } };
  for (const f of HOLD_FIELDS[tab] || []) { const bad = parsed.cols[f] !== undefined && offList(ctx.lists, tab, f, canon[f]); if (bad) return { outcome: 'hold', note: `${bad}; fix it in RankHub (or add it to the sheet's dropdown)` }; } // sheet-dropdowns
  if (quiet) return { outcome: 'wait', note: 'waiting for the quiet window (Tally writes on :00/:15/:30/:45)' };
  const row = nextFreeRow(tab, rows[tab], parsed, taken[tab]);
  taken[tab].add(row);
  const writes = []; const verify = [];
  for (const [f, col] of Object.entries(parsed.cols)) {
    const kind = LINE_FIELDS[tab][f]?.kind || 'text';
    const c = f === 'job_code' ? code : (canon[f] ?? '');
    writes.push({ range: a1(title, row, col), value: sheetCell(kind, c) });
    verify.push({ tab, row, col, kind, canon: c, code });
  }
  return { outcome: 'write', writes, verify, append: { tab, row, code }, link: { ...l, row_hint: row }, job, logLine: `Roofing Books: ${TAB_LABEL[tab]} line added (row ${row})` };
}

// Read-back check: every planned cell equals what was written (same value, any dress), and an appended row's Job ID
// is on that row exactly once in the tab.
function verifyPlan(plan, readRows, labels, types = TYPES) {
  for (const v of plan.verify || []) {
    const got = String(readRows[v.tab]?.[v.row - 1]?.[v.col] ?? '');
    const c = v.kind === 'text' ? got.trim() : canonSheet(v.kind, got, labels, types);
    if (c !== String(v.canon ?? '')) return `read-back mismatch in ${TAB_LABEL[v.tab]} row ${v.row}, column ${colLetter(v.col)}`;
  }
  return null;
}

export async function drainOutbox(scope, { settings, client, write = true, book: given, rows: givenRows, log = () => {} } = {}) {
  const st = settings || await settingsRow(scope);
  const m = mappingOf(st);
  const pending = await q("SELECT * FROM field_sync_outbox WHERE workspace_id=? AND project_id=? AND state='pending' ORDER BY id LIMIT 100", [scope.workspaceId, scope.projectId]);
  const res = { written: 0, done: 0, skipped: 0, held: 0, waiting: 0, cells: 0, plans: [] };
  if (!pending.length) return res;
  const titles = Object.fromEntries(TAB_KEYS.map(k => [k, m.tabs[k].title]));
  const need = [...new Set(pending.map(o => ENTITY_TAB[o.entity]).filter(t => t !== 'ar' && pushes(m, t)))];
  const labels = await statusLabels(scope);
  const lists = parseLists(st.lists); const types = typeLabelsOf(lists); // sheet-dropdowns
  let rows = givenRows || {};
  if (!givenRows && need.length) {
    const vals = await client.batchGet(st.spreadsheet_id, need.map(t => titles[t]));
    rows = Object.fromEntries(need.map(t => [t, vals[titles[t]] || []]));
  }
  const book = given || {};
  for (const t of need) if (!book[t] && rows[t]) { try { book[t] = parseTab(t, rows[t], labels, types); } catch (e) { if (!e.crm) throw e; book[t] = null; res.plans.push({ tab: t, error: e.message }); } }
  const ctx = { scope, m, book, rows, titles, taken: { master: new Set(), costing: new Set(), ap: new Set() }, quiet: inQuiet(cfg.now(), m.quiet), labels, lists, types };
  const plans = [];
  for (const ob of pending) {
    const tab = ENTITY_TAB[ob.entity];
    let plan;
    if (tab === 'ar') plan = { outcome: 'skip', note: 'A/R is read-only in the Roofing Books (invoicing and Paid stay in the sheet)' };
    else if (!pushes(m, tab)) plan = { outcome: 'skip', note: `${TAB_LABEL[tab]} is not pushed in this mapping` };
    else if (!book[tab]) plan = { outcome: 'hold', note: `${TAB_LABEL[tab]} tab could not be read` };
    else {
      const link = await one('SELECT * FROM field_sync_links WHERE workspace_id=? AND project_id=? AND tab=? AND entity_id=?', [scope.workspaceId, scope.projectId, tab, ob.entity_id]).then(l => (l ? { ...l, base: parseBase(l.base) } : null));
      const args = { parsed: book[tab], title: titles[tab], link, payload: parseBase(ob.payload) };
      plan = tab === 'master' ? await planJobOne(ctx, ob, args) : await planLineOne(ctx, ob, tab, args);
    }
    plans.push({ ob, plan });
    res.plans.push({ entity: ob.entity, entity_id: Number(ob.entity_id), outcome: plan.outcome, cells: (plan.writes || []).length, note: plan.note || '' });
  }
  if (!write) return res;
  const writes = plans.filter(p => p.plan.outcome === 'write').flatMap(p => p.plan.writes);
  let readRows = rows;
  if (writes.length) {
    try { await client.batchUpdate(st.spreadsheet_id, writes.map(w => ({ range: w.range, values: [[w.value]] }))); }
    catch (e) {
      // A refused write (400: a dropdown that rejects the value, a protected range) is not going to pass on a retry:
      // the batch is held for the owner. Quota and server errors propagate and back off with the rows still pending.
      if (!e.sheets || e.retryable || e.status !== 400) throw e;
      for (const p of plans) if (p.plan.outcome === 'write') p.plan = { ...p.plan, outcome: 'hold', note: `Google refused the write: ${e.message}` };
      writes.length = 0;
    }
    res.cells = writes.length;
    if (writes.length) {
      const vals = await client.batchGet(st.spreadsheet_id, need.map(t => titles[t]));
      readRows = Object.fromEntries(need.map(t => [t, vals[titles[t]] || []]));
    }
  }
  // An appended Job ID must sit on exactly one row (a racing Tally append would show up as two, or as none).
  const keyCount = (t, code) => {
    const p = book[t]; const col = p?.cols.job_code;
    return (readRows[t] || []).slice((p?.header ?? 0) + 1).filter(r => squash(r[col]) === squash(code)).length;
  };
  await tx(async db => {
    for (const { ob, plan } of plans) {
      let state = 'done'; let err = plan.note || '';
      if (plan.outcome === 'write') {
        const bad = verifyPlan(plan, readRows, labels, types) || (plan.append && plan.append.tab === 'master' && keyCount('master', plan.append.code) !== 1 ? `Job ID ${plan.append.code} is on ${keyCount('master', plan.append.code)} rows after the append` : null);
        if (bad) { state = 'hold'; err = `${bad}; check the sheet (another writer may have used the same row)`; }
        else {
          res.written++;
          if (plan.job && plan.logLine) await writeLog(db, scope, plan.job.id, 'note', plan.logLine, { source: 'app' });
          for (const c of plan.conflicts || []) {
            const spec = MASTER[c.f];
            await writeLog(db, scope, plan.job.id, 'note', `Sheet sync conflict on ${labelOf('master', c.f)}: the Roofing Books had ${showCanon(spec.kind, c.s)}, RankHub wrote ${showCanon(spec.kind, c.a)} over it (RankHub is the main record)`, { source: 'app' });
          }
        }
      } else if (plan.outcome === 'hold') state = 'hold';
      else if (plan.outcome === 'skip') state = 'skipped';
      else if (plan.outcome === 'wait') { res.waiting++; await db.run('UPDATE field_sync_outbox SET last_error=? WHERE id=?', [err.slice(0, 500), ob.id]); continue; }
      if (state !== 'hold' && plan.link) await saveLink(db, scope, ENTITY_TAB[ob.entity], plan.link);
      if (state === 'hold' && plan.collision) await saveLink(db, scope, 'master', { ...plan.collision, base: {}, state: 'collision', note: 'Same Job ID, different customer in the sheet' });
      if (state === 'hold') {
        res.held++;
        await db.run("UPDATE field_sync_outbox SET state='hold', attempts=attempts+1, last_error=? WHERE id=?", [err.slice(0, 500), ob.id]);
        const jobId = ob.entity === 'job' ? ob.entity_id : (plan.job?.id ?? null);
        if (jobId && await db.get('SELECT id FROM field_jobs WHERE id=?', [jobId])) await writeLog(db, scope, jobId, 'note', `Sheet sync on hold: ${err}`.slice(0, 2000), { source: 'app' });
        continue;
      }
      if (state === 'skipped') res.skipped++; else res.done++;
      // Only a row nobody re-queued during the drain is finished; an edited-again record stays pending for the next drain.
      const r = await db.run(`UPDATE field_sync_outbox SET state=?, pending_key=NULL, attempts=attempts+1, last_error=?, done_at=NOW(3) WHERE id=? AND version=?`, [state, err.slice(0, 500), ob.id, ob.version]);
      if (!r.affectedRows) await db.run('UPDATE field_sync_outbox SET attempts=attempts+1 WHERE id=?', [ob.id]);
    }
  });
  log('info', `sheet sync push p${scope.projectId}: ${res.written} written, ${res.done} done, ${res.held} held, ${res.waiting} waiting, ${res.cells} cells`);
  return res;
}

async function statusLabels(scope) {
  try { const rows = await listStatuses(scope); return [...new Set([...STATUSES, ...rows.map(r => r.label)])]; } catch { return STATUSES; }
}

// ---- one sync pass: pull (when the sheet changed, or every 15 min), then drain ----
async function readBook(client, st, m, labels, tabs, types = TYPES) {
  const titles = tabs.map(t => m.tabs[t].title);
  const vals = await client.batchGet(st.spreadsheet_id, titles);
  const rows = {}; const book = {};
  for (const t of tabs) { rows[t] = vals[m.tabs[t].title] || []; book[t] = parseTab(t, rows[t], labels, types); }
  return { rows, book };
}

// ---- sheet-dropdowns (migration 146): read the sheet's dropdown rules and keep them on the settings row ----
// Sampled on the first data row under the header and the last Job ID row of each list-bearing tab (the rule sits on
// every data row in practice); a ONE_OF_RANGE rule (Settings!A2:A20) is resolved with one plain values read. Two free
// calls, only when the sheet changed (and on the dry run). Returns the lists; a failure leaves the old lists in place.
export async function refreshLists(client, st, m, book, { log = () => {} } = {}) {
  const want = [];
  for (const tab of Object.keys(LIST_FIELDS)) {
    const p = book[tab]; const title = m.tabs[tab]?.title;
    if (!p || !title || !LIST_FIELDS[tab].some(f => p.cols[f] !== undefined)) continue;
    const last = Math.max(0, ...p.records.filter(r => JOB_ROW.test(r.code)).map(r => r.row));
    const rowsAt = [...new Set([p.header + 2, last || p.header + 2])];
    const width = Math.max(p.width, ...Object.values(p.cols).map(c => c + 1));
    want.push({ tab, title, ranges: rowsAt.map(r => `${quoteTab(title)}!A${r}:${colLetter(width - 1)}${r}`) });
  }
  if (!want.length) return parseLists(st.lists);
  let lists;
  try {
    const grids = await client.validations(st.spreadsheet_id, want.flatMap(w => w.ranges));
    const rulesByTab = {};
    for (const w of want) rulesByTab[w.tab] = rulesOfGrid({ data: grids.filter(g => g.title === w.title).flatMap(g => g.data) });
    const ranges = [...new Set(Object.values(rulesByTab).flatMap(r => Object.values(r).map(x => x.range).filter(Boolean)))];
    const resolved = ranges.length ? await client.getRanges(st.spreadsheet_id, ranges) : {};
    lists = {};
    for (const w of want) lists[w.tab] = listsOfTab(w.tab, rulesByTab[w.tab], book[w.tab].cols, resolved);
  } catch (e) {
    if (!e.sheets) throw e;
    log('warn', `sheet sync p${st.project_id}: dropdown rules not read (${e.status || ''}); keeping the last ones`);
    return parseLists(st.lists);
  }
  await setResult(st.id, { lists: JSON.stringify(lists), lists_at: cfg.now() });
  st.lists = JSON.stringify(lists);
  const n = Object.values(lists).reduce((a, t) => a + Object.keys(t).length, 0);
  log('info', `sheet sync p${st.project_id}: ${n} dropdown list${n === 1 ? '' : 's'} read from the sheet`);
  return lists;
}
// The project's mirrored dropdowns for the forms and the store: { master: { company: { values, strict } ... }, ap: {...} }.
export async function sheetLists(scope) {
  const st = await settingsRow(scope).catch(() => null);
  return parseLists(st?.lists);
}
// Jobs and payables whose value a strict sheet dropdown rejects (typed before the lists were mirrored): per field,
// the count and the values, so the owner can fix them from the panel. Values here are field values, never customer data.
export async function offListCounts(scope, lists) {
  const out = [];
  const check = async (tab, f, table, col, extra = '') => {
    const l = listOf(lists, tab, f);
    if (!l?.strict) return;
    const rows = await q(`SELECT ${col} AS v, COUNT(*) AS n FROM ${table} WHERE workspace_id=? AND project_id=?${extra} AND ${col}<>'' GROUP BY ${col}`, [scope.workspaceId, scope.projectId]);
    const off = rows.filter(r => !l.values.some(v => v.toLowerCase() === String(r.v).trim().toLowerCase()));
    if (off.length) out.push({ tab, field: f, label: LIST_LABELS[f], count: off.reduce((a, r) => a + Number(r.n), 0), values: off.map(r => String(r.v)).slice(0, 20) });
  };
  const live = await notTrashed('');
  for (const f of HOLD_FIELDS.master) await check('master', f, 'field_jobs', f, live);
  for (const f of HOLD_FIELDS.ap) await check('ap', f, 'field_ap', f);
  return out;
}

export async function syncProject(scope, { pull = true, push = true, force = false, log = () => {} } = {}) {
  const st = await settingsRow(scope);
  if (!st || !Number(st.enabled) || disabledGlobally()) return { skipped: 'disabled' };
  const now = cfg.now();
  if (!force && st.next_try_at && new Date(st.next_try_at) > now) return { skipped: 'backoff' };
  const m = mappingOf(st);
  const client = clientFor(scope.workspaceId);
  const out = { pulled: false };
  try {
    const labels = await statusLabels(scope);
    let types = typeLabelsOf(parseLists(st.lists)); // sheet-dropdowns
    if (pull) {
      const ver = await client.version(st.spreadsheet_id);
      const due = force || ver.version !== st.last_version || !st.last_full_at || now - new Date(st.last_full_at) >= FULL_EVERY_MS;
      if (due) {
        const tabs = TAB_KEYS.filter(t => pulls(m, t));
        const { rows, book } = await readBook(client, st, m, labels, tabs, types);
        // The sheet changed: its dropdown rules may have too. Read them before the merge so a new Type is readable.
        const lists = await refreshLists(client, st, m, book, { log });
        const fresh = typeLabelsOf(lists);
        if (fresh.join('\n') !== types.join('\n')) { types = fresh; for (const t of tabs) book[t] = parseTab(t, rows[t], labels, types); }
        const rep = await applyPull(scope, book, { write: true, labels, types });
        out.pulled = true;
        out.pull = summarize(rep);
        await setResult(st.id, { last_version: ver.version, last_pull_at: now, last_full_at: now });
        log('info', `sheet sync pull p${scope.projectId}: ${rep.created.length} created, ${rep.updated.length} updated, ${rep.conflicts.length} conflicts, ${rep.rejected.length} rejected`);
      }
    }
    if (push) {
      const res = await drainOutbox(scope, { settings: st, client, log });
      out.push = { written: res.written, done: res.done, held: res.held, waiting: res.waiting, skipped: res.skipped, cells: res.cells };
      // Our own writes bump the Drive version, so the next tick reads the tabs once more and merges them as no-ops.
      // Remembering the post-push version instead could hide a Tally edit made between this pull and this push.
      if (res.cells) await setResult(st.id, { last_push_at: now });
    }
    await setResult(st.id, { backoff_s: 0, next_try_at: null, last_error: '', last_result: JSON.stringify(out).slice(0, 500) });
    return out;
  } catch (e) {
    if (!e.sheets && !e.crm) throw e;
    const backoff = nextBackoff(Number(st.backoff_s) || 0, e.retryAfterS);
    await setResult(st.id, { backoff_s: backoff, next_try_at: new Date(now.getTime() + backoff * 1000), last_error: String(e.message).slice(0, 500) });
    log('warn', `sheet sync p${scope.projectId} backing off ${backoff}s: ${e.status || ''} ${e.retryable ? 'retryable' : 'not retryable'}`);
    return { error: e.message, backoff_s: backoff, retryable: !!e.retryable };
  }
}
function summarize(rep) {
  return {
    created: rep.created.length, updated: rep.updated.length, linked: rep.linked.length, conflicts: rep.conflicts.length, rejected: rep.rejected.length,
    gone: rep.gone.length, duplicates: rep.duplicates.length, notes: rep.notes.length, app_dirty: rep.app_dirty,
    lines: Object.fromEntries(Object.entries(rep.lines).map(([t, c]) => [t, c])),
  };
}

// Dry run: reads the mapped tabs, runs the pull in a rolled-back transaction, plans the pending pushes without writing,
// and counts app-only jobs. Nothing is written to the app or the sheet. Owner/admin only (the route guards it).
export async function dryRun(scope) {
  const st = await settingsRow(scope);
  if (!st?.spreadsheet_id) fail(400, 'Save the sheet link first');
  const m = mappingOf(st);
  if (!m.tabs.master.title) fail(400, 'Pick the Master List tab first');
  const client = clientFor(scope.workspaceId);
  const labels = await statusLabels(scope);
  let types = typeLabelsOf(parseLists(st.lists)); // sheet-dropdowns
  let rows; let book;
  const tabs = TAB_KEYS.filter(t => m.tabs[t].mode !== 'off' && m.tabs[t].title);
  try {
    ({ rows, book } = await readBook(client, st, m, labels, tabs, types));
    const fresh = typeLabelsOf(await refreshLists(client, st, m, book));
    if (fresh.join('\n') !== types.join('\n')) { types = fresh; for (const t of tabs) book[t] = parseTab(t, rows[t], labels, types); }
  } catch (e) { if (e.sheets) fail(e.status === 404 ? 404 : 502, `Could not read the sheet: ${e.message}`); throw e; }
  const pullBook = Object.fromEntries(Object.entries(book).filter(([t]) => pulls(m, t)));
  const pull = await applyPull(scope, pullBook, { write: false, labels, types });
  const push = await drainOutbox(scope, { settings: st, client, write: false, book, rows });
  const codes = new Set((book.master?.records || []).filter(r => JOB_ROW.test(r.code)).map(r => squash(r.code)));
  const appJobs = await q('SELECT job_code FROM field_jobs WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL', [scope.workspaceId, scope.projectId]);
  const appOnly = appJobs.filter(j => !codes.has(squash(j.job_code))).map(j => j.job_code);
  const headers = Object.fromEntries(Object.entries(book).map(([t, p]) => [t, { header_row: p.header + 1, mapped: Object.keys(p.cols).map(f => TABS[t].cols[f][0]), rows: p.records.length }]));
  const report = { pull, push: { pending: push.plans.length, plans: push.plans }, app_only: appOnly.slice(0, 200), app_only_count: appOnly.length, headers };
  const summary = `${pull.created.length} new from sheet, ${pull.updated.length} updated, ${pull.linked.length} linked, ${pull.conflicts.length} conflicts, ${pull.rejected.length} rejected, ${appOnly.length} app-only`;
  await setResult(st.id, { dry_run_at: cfg.now(), dry_run_summary: summary.slice(0, 500) });
  return report;
}

// ---- status for the panel and the board banner ----
export async function syncStatus(scope) {
  const st = await settingsRow(scope).catch(() => null);
  if (!st) return { configured: false, enabled: false, mapping: defaultMapping(), modes: MODES, tab_names: TAB_NAMES };
  const counts = Object.fromEntries((await q("SELECT state, COUNT(*) AS n FROM field_sync_outbox WHERE workspace_id=? AND project_id=? AND state IN ('pending','hold') GROUP BY state", [scope.workspaceId, scope.projectId])).map(r => [r.state, Number(r.n)]));
  const holds = await q(`SELECT o.id, o.entity, o.entity_id, o.last_error, o.updated_at, j.job_code FROM field_sync_outbox o
    LEFT JOIN field_jobs j ON j.id = CASE WHEN o.entity='job' THEN o.entity_id ELSE NULL END
    WHERE o.workspace_id=? AND o.project_id=? AND o.state='hold' ORDER BY o.id DESC LIMIT 20`, [scope.workspaceId, scope.projectId]);
  const links = Object.fromEntries((await q("SELECT state, COUNT(*) AS n FROM field_sync_links WHERE workspace_id=? AND project_id=? GROUP BY state", [scope.workspaceId, scope.projectId])).map(r => [r.state, Number(r.n)]));
  let last = null; try { last = st.last_result ? JSON.parse(st.last_result) : null; } catch { last = null; }
  const lists = parseLists(st.lists); // sheet-dropdowns: what the forms mirror, and the app values the sheet would reject
  const dropdowns = Object.entries(lists).flatMap(([tab, fs]) => Object.entries(fs).map(([f, l]) => ({ tab, field: f, label: LIST_LABELS[f], tab_name: TAB_NAMES[tab], values: l.values, strict: l.strict })));
  const off_list = await offListCounts(scope, lists);
  return {
    configured: true, enabled: !!Number(st.enabled), spreadsheet_id: st.spreadsheet_id, url: `https://docs.google.com/spreadsheets/d/${st.spreadsheet_id}/edit`,
    lists, dropdowns, lists_at: st.lists_at, off_list,
    mapping: mappingOf(st), modes: MODES, tab_names: TAB_NAMES, last_pull_at: st.last_pull_at, last_push_at: st.last_push_at, next_try_at: st.next_try_at,
    backoff_s: Number(st.backoff_s) || 0, last_error: st.last_error, last: last, dry_run_at: st.dry_run_at, dry_run_summary: st.dry_run_summary,
    needs_dry_run: !st.dry_run_at || (st.mapping_updated_at && new Date(st.dry_run_at) < new Date(st.mapping_updated_at)),
    pending: counts.pending || 0, held: counts.hold || 0, holds, links, global_off: disabledGlobally(),
  };
}
// One line for the Job Board banner when sync needs a look (errors, holds, Job ID collisions). Null when fine or off.
// detail=false (a role without money.view): the failure is named, its text is not (an error can quote a sheet cell).
export async function syncAlert(scope, { detail = true } = {}) {
  const st = await settingsRow(scope).catch(() => null);
  if (!st || !Number(st.enabled)) return null;
  const held = Number((await one("SELECT COUNT(*) AS n FROM field_sync_outbox WHERE workspace_id=? AND project_id=? AND state='hold'", [scope.workspaceId, scope.projectId]))?.n || 0);
  const coll = Number((await one("SELECT COUNT(*) AS n FROM field_sync_links WHERE workspace_id=? AND project_id=? AND state='collision'", [scope.workspaceId, scope.projectId]))?.n || 0);
  const parts = [];
  if (st.last_error) parts.push(detail ? `the last sync failed (${String(st.last_error).slice(0, 120)}); retrying` : 'the last sync failed; retrying');
  if (held) parts.push(`${held} change${held === 1 ? '' : 's'} on hold`);
  if (coll) parts.push(`${coll} Job ID${coll === 1 ? '' : 's'} used by different customers in the sheet and the app`);
  return parts.length ? { message: `Roofing Books sync: ${parts.join('; ')}.`, url: `/field/import?project=${scope.projectId}#sheet-sync` } : null;
}
// Put held rows back in the queue (owner/admin, after fixing the sheet).
export async function retryHeld(scope) {
  const r = await q("UPDATE field_sync_outbox SET state='pending', last_error='' WHERE workspace_id=? AND project_id=? AND state='hold'", [scope.workspaceId, scope.projectId]);
  if (r.affectedRows) await enqueueSync(scope).catch(() => null);
  return { requeued: r.affectedRows };
}

// ---- scheduling ----
export const enqueueSync = scope => enqueue(SHEET_SYNC_JOB, { key: `sheet-sync:${scope.projectId}`, projectId: scope.projectId }, { workspaceId: scope.workspaceId, dedupe: true });
// The worker's 60-second scheduler: one deduped job per enabled project that is not backing off.
export async function ensureSheetSyncJobs() {
  if (disabledGlobally()) return 0;
  const rows = await q('SELECT workspace_id, project_id FROM field_sync_settings WHERE enabled=1 AND (next_try_at IS NULL OR next_try_at <= NOW(3))').catch(() => []);
  for (const r of rows) await enqueueSync({ workspaceId: r.workspace_id, projectId: r.project_id }).catch(() => null);
  return rows.length;
}
// Exclusive per project: the minute job and the after-commit drain never run at the same time.
export async function runSync(scope, opts = {}) {
  const r = await withAdvisoryLock(`sheet-sync:${scope.projectId}`, () => syncProject(scope, opts), { waitSeconds: 0 });
  return r.acquired ? r.value : { skipped: 'busy' };
}
registerJob(SHEET_SYNC_JOB, async (job, { log = () => {} } = {}) => {
  const scope = { workspaceId: job.workspace_id, projectId: Number(job.payload.projectId), userId: null };
  return { done: true, result: await runSync(scope, { log }) };
});
// After-commit drain (spec rev 2 item 3): an outbox write starts a push right away instead of waiting for the tick.
// Never awaited by the request; a failure only leaves the row pending for the next tick.
onQueued(scope => {
  if (!cfg.inline || disabledGlobally()) return;
  const t = setTimeout(() => { runSync({ ...scope, userId: null }, { pull: false }).catch(() => {}); }, 0);
  t.unref?.();
});
