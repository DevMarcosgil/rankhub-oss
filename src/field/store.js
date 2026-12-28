// src/field/store.js
// Field jobs: the JobNimbus half of the Jobs + Camera lane (docs/superpowers/specs/2026-10-02-jobs-camera-design.md).
// Same rules as the CRM store: every function takes a scope { workspaceId, projectId, userId } resolved from the
// session; money is cents; a number is only ever what Marcos typed or the sheet holds.
import { requireClearStage } from './roofr-blocking-tasks.js';
import { q, one } from '../db.js';
import { tx, txRetry, fail, str, idOf, activity, createContact, CrmError } from '../crm/store.js';
import { notify, notifyMentions } from '../crm/notifications.js'; // jn107
import * as extras from './checklists-extra.js'; // migration 097: conditional items, kinds, shared templates, AI draft
import { emitEvent } from '../crm/events.js'; // Roofr plan 3: job.status workflow trigger from moveJob
import * as boards from './boards.js'; // migration 104: custom statuses + workflows, board prefs, merge, job documents
import * as org from './jobs-org.js'; // 104: geocodeJob after a job's address lands (only when GEOCODE_ENABLED=1)
import { queueSync } from './sync-outbox.js'; // 114: Roofing Books sheet sync outbox (no-op unless enabled for the project)
import { requireJobAccess, jobFilterSql, visibleJobIds } from './job-access.js'; // BUG-002: assigned-only roles see only their jobs
import * as journeySync from '../journey-sync.js'; // journey (140): a job write moves or creates its CRM deal
import * as logPrivacy from './log-privacy.js'; // r12: per-rep commission amounts in Job Log lines (migration 128)
import { listsFor, checkList, listOf, clean as cleanList, APP_TYPES } from './sheet-lists.js'; // sheet-dropdowns (146): the Roofing Books' dropdowns gate app edits; Concierge Plan A: APP_TYPES
import * as books from '../books/hooks.js'; // Books P2: posting hooks (no-op until the project's ledger is live)
import * as vendors from '../books/vendors.js'; // Books PR 5: every bill names its vendor (find-or-create by supplier)
import { creationSourceOf } from './board-view.js'; // RX-w1-15: how the job was made, written in the same INSERT
import { currentContext } from '../context.js'; // RX-w1-15: a call made through REST API v1 or MCP carries via: 'api' for every job it creates
import { getProfile } from './workspace-profile.js'; // Roofr L5: default folders on every new job
// G-09 event spine (HARNESS_SPINE, default off): lifecycle writes here also append to the
// one shared event log (src/harness/event-spine.js) through the caller's own transaction
// handle, so intake -> job -> dispatch -> estimate -> invoice share one context. Lazy +
// best-effort by design: appendEventQuiet no-ops while the flag is off and never throws —
// a spine failure can never break a job, move or invoice write.
const spineAppend = async (db, scope, eventType, jobId, payload) => {
  try {
    const m = await import('../harness/event-spine.js');
    await m.appendEventQuiet({ workspaceId: scope.workspaceId, projectId: scope.projectId, jobId, eventType, payload, actor: { kind: 'surface', source: 'field/store' } }, db);
  } catch { /* the spine never breaks the surface write */ }
};
import * as payables from '../books/payables.js'; // Books PR 5: due date, account, paying bank, approval guard
// Realty field RF4: a Turn job's status carries its turnover and the unit status (src/pm/turnovers.js followTurnJob).
// Lazy: src/pm/turnovers.js imports this file.
const pmTurns = () => import('../pm/turnovers.js');
const jobPeople = () => import('./job-people.js'); // R5a: lazy, job-people.js imports this file

// The nine sheet statuses: the seed of every project's Default workflow (104) and the fallback before it is seeded.
// Builtin: the UI never renames or removes them; custom statuses are additive (src/field/boards.js).
export const STATUSES = ['Needs Bid', 'Bid Submitted', 'Sold', 'Scheduled', 'In Progress', 'Completed', 'Invoiced', 'Paid', 'Canceled'];
// Realty field RF1 (2026-10-08): the property job types (spec "Data model", seeds). Code, not a table (PLAT:48). Offered on
// every project until platform P2's pack filter shows them to the realty vertical only (Marcos 2026-10-08: RF1 before P2).
export const PM_TYPES = ['Maintenance', 'Turn', 'Inspection', 'Listing prep', 'Showing', 'Transaction'];
export const TYPES = ['Repair', 'Reroof', 'Paint', 'Doors', 'Interior', 'Other', ...PM_TYPES];
// 104: customer-journey step keyed on field_statuses.journey_step (the UX lane syncs CRM stages on it). Required
// on every custom status; the nine builtins carry theirs from boards.DEFAULT_STATUSES.
export { JOURNEY_STEPS } from './boards.js'; // a live re-export: boards.js and store.js import each other through crm/store.js
export const DATE_FIELDS = ['date_received', 'date_sales', 'date_contract', 'date_permit_app', 'date_material_del', 'date_build_start', 'date_build_end', 'date_completed'];
const TEXT = { company: 80, address: 255, lead_source: 60, sales_rep: 80, crew: 120, description: 5000, notes: 10000, city: 100, state: 100, zip: 20 };
// Sheet header for each column: used in log lines so the Job Log reads like the sheet. BUG-046 (r11-jobs): the display
// label is 'Date Received'; the sheet's own header 'Date Recieved' stays as is in import.js / sheet-sync.js.
export const LABELS = {
  company: 'Company', status: 'Status', type: 'Type', address: 'Address', lead_source: 'Lead Source', sales_rep: 'Sales Rep',
  estimated_minutes: 'Estimated labor (minutes)', squares: 'Squares', description: 'Repair Description', price_cents: 'Repair Price', crew: 'Crew Assigned',
  date_received: 'Date Received', date_sales: 'Sales Date', date_contract: 'Contract Date', date_permit_app: 'Permit App Date',
  date_material_del: 'Material Del Date', date_build_start: 'Build Start Date', date_build_end: 'Build End Date', date_completed: 'Date Completed',
  notes: 'Notes', city: 'City', state: 'State', zip: 'ZIP',
};

export function centsOf(v, label = 'Amount') {
  if (v == null || String(v).trim() === '') return null;
  // Plain digits or correct thousands grouping only: '1234,567' or ',500' is refused, never read as a number.
  const raw = String(v).trim().replace(/^\$/, '');
  if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(raw)) fail(400, `${label} must be a dollar amount like 1500 or 1,500.00`);
  const s = raw.replace(/,/g, '');
  const [d, c = ''] = s.split('.');
  const n = Number(d) * 100 + Number((c + '00').slice(0, 2));
  if (!Number.isSafeInteger(n) || n > 100000000000) fail(400, `${label} is too large`);
  return n;
}
export function money(cents) {
  return `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
export function dateOf(v, label = 'Date') {
  if (v == null || String(v).trim() === '') return null;
  const s = String(v).trim();
  let y; let m; let d; let r;
  if ((r = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) [, y, m, d] = r;
  else if ((r = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/))) { [, m, d, y] = r; if (y.length === 2) y = `20${y}`; }
  else fail(400, `${label} must be a date like 2026-10-02 or 10/2/2026`);
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const t = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== iso) fail(400, `${label} is not a real date`);
  return iso;
}
// mysql2 runs with timezone 'Z' (src/db.js), so a DATE comes back as UTC midnight.
export function fmtDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}
export function lastNameOf(name) {
  // Remove trailing suffixes (jr, sr, ii, iii, iv, v) with optional comma/period
  let clean = String(name || '').trim().replace(/,?\s*(jr|sr|ii|iii|iv|v)\.?\s*$/i, '').trim();
  const words = clean.split(/\s+/).filter(Boolean);
  // Normalize non-ASCII characters: decompose and remove diacritics
  const last = (words[words.length - 1] || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]/g, '');
  return last ? last[0].toUpperCase() + last.slice(1) : 'Job';
}
// Business time zone is America/New_York: "today" and the Job ID year follow Eastern time, not UTC, so a job
// logged at 9 pm on Dec 31 still gets that day and that year. `at` is injectable for tests.
export const BUSINESS_TZ = 'America/New_York';
const ET_PARTS = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function etParts(at) {
  return Object.fromEntries(ET_PARTS.formatToParts(at).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
}
export function businessDay(at = new Date()) {
  const p = etParts(at);
  return { date: `${p.year}-${p.month}-${p.day}`, yy: Number(p.year) % 100 };
}
// The last `n` business days ending on the business day of `at`, oldest first. Walks calendar dates (not 24 h steps),
// so the day the clocks change never repeats or drops a date.
export function businessDays(n, at = new Date()) {
  const [y, m, d] = businessDay(at).date.split('-').map(Number);
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(new Date(Date.UTC(y, m - 1, d - i)).toISOString().slice(0, 10));
  return out;
}
// 'YYYY-MM-DD HH:MM' in Eastern time, for the Job Log "When" column. DATETIME columns come back as UTC (src/db.js).
export function businessTime(at) {
  const p = etParts(at instanceof Date ? at : new Date(at));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
const today = () => businessDay().date;

const CODE = /^\d{2,4}-\d{1,4}(-[A-Za-z0-9]+)*$/;
const pad = n => String(n).padStart(2, '0');
function pick(v, list, label) {
  const s = String(v).trim().toLowerCase();
  const hit = list.find(x => x.toLowerCase() === s);
  if (!hit) fail(400, `${label} must be one of: ${list.join(', ')}`);
  return hit;
}
export function squaresOf(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/,/g, ''));
  if (!Number.isFinite(n) || n < 0 || n > 99999) fail(400, 'Squares must be a number');
  return Math.round(n * 100) / 100;
}
function show(col, v) {
  if (v == null || v === '') return '(blank)';
  return col === 'price_cents' ? money(v) : String(v);
}

// Validated column values for an insert or update. A key the caller did not send keeps base[key]. labels is the
// job's workflow's status list (104); STATUSES until a project has one.
// lists (sheet-dropdowns): the Roofing Books' dropdowns; a strict one refuses a value outside it, any one returns its
// own spelling. Sheet and import rows pass {} (the sheet is where their values came from).
function jobFields(input, base = {}, labels = STATUSES, lists = {}) {
  const out = {};
  // A text field is checked against its list only when the edit changes it: a value typed before the lists were
  // mirrored stays as it is (flagged on the form, held by the push) and never locks the rest of the job.
  for (const [k, max] of Object.entries(TEXT)) {
    if (input[k] === undefined) { out[k] = base[k] ?? ''; continue; }
    const s = str(input[k], { max, label: LABELS[k] });
    out[k] = s.toLowerCase() === String(base[k] ?? '').trim().toLowerCase() ? (base[k] ?? s) : checkList(lists, 'master', k, s);
  }
  out.status = input.status === undefined ? (base.status ?? 'Needs Bid') : input.status === '' ? '' : pick(input.status, labels, 'Status');
  out.type = input.type === undefined ? (base.type ?? '') : input.type === '' ? '' : pick(input.type, typeLabels(lists), 'Type');
  if (input.price !== undefined) out.price_cents = centsOf(input.price, 'Price');
  else if (input.price_cents !== undefined) {
    if (input.price_cents !== null && (!Number.isSafeInteger(Number(input.price_cents)) || Number(input.price_cents) < 0)) fail(400, 'Price is invalid');
    out.price_cents = input.price_cents === null ? null : Number(input.price_cents);
  } else out.price_cents = base.price_cents == null ? null : Number(base.price_cents);
  out.squares = input.squares === undefined ? (base.squares == null ? null : Number(base.squares)) : squaresOf(input.squares);
  out.estimated_minutes = input.estimated_minutes === undefined ? (base.estimated_minutes ?? null) : minutesOf(input.estimated_minutes, 'Estimated labor', { max: 4294967295 });
  for (const d of DATE_FIELDS) out[d] = input[d] === undefined ? fmtDate(base[d]) : dateOf(input[d], LABELS[d]);
  return out;
}
// The Type labels an app edit may pick: the sheet's Type dropdown when it is strict, else that list plus TYPES. The
// app's own Types (APP_TYPES: Concierge) are always offered, strict list or not (Concierge Plan A).
export function typeLabels(lists = {}) {
  const l = listOf(lists, 'master', 'type');
  if (!l) return [...TYPES, ...APP_TYPES];
  return l.strict ? cleanList([...l.values, ...APP_TYPES]) : cleanList([...l.values, ...TYPES, ...APP_TYPES]);
}
// The lists a write is checked against. An app edit meets them as they are (a strict list refuses). A sheet or import
// row is never refused (its values are the sheet's own, "Warranty" included): it sees every list as warning-only, so
// it still takes the list's spelling and the sheet's Type values are valid Types.
// One read per transaction: a pull or import creates hundreds of rows on one db handle (WeakMap: nothing outlives it).
const listsMemo = new WeakMap();
export async function listsCached(db, scope) {
  if (!db || typeof db !== 'object') return listsFor(db, scope);
  let m = listsMemo.get(db);
  if (!m) { m = new Map(); listsMemo.set(db, m); }
  const k = String(scope.projectId);
  if (!m.has(k)) m.set(k, await listsFor(db, scope));
  return m.get(k);
}
async function listsForSource(db, scope, source) {
  const lists = await listsCached(db, scope);
  if (source !== 'sheet' && source !== 'import') return lists;
  return Object.fromEntries(Object.entries(lists).map(([tab, fs]) => [tab, Object.fromEntries(Object.entries(fs).map(([f, l]) => [f, { ...l, strict: false }]))]));
}
function changesOf(row, f, skip = null) {
  const out = [];
  const skips = [].concat(skip ?? []);
  for (const [c, v] of Object.entries(f)) {
    if (skips.includes(c)) continue;
    let before = row[c];
    if (c.startsWith('date_')) before = fmtDate(before);
    else if ((c === 'squares' || c === 'price_cents') && before != null) before = Number(before);
    else if ((c === 'description' || c === 'notes') && before == null) before = '';
    if ((before ?? '') !== (v ?? '')) out.push(`${LABELS[c] || c}: ${show(c, before)} → ${show(c, v)}`);
  }
  return out;
}

// r12 log privacy (migration 128): a commission line carries extra.commission_id and extra.subject_worker_id (the rep's
// field_workers row; null for a free-text rep), so src/field/log-privacy.js can show its amount only to that rep,
// owner/admin and money.edit. Every other line leaves both NULL.
const idOrNull = v => (v == null || v === '' ? null : Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
export async function writeLog(db, scope, jobId, kind, said, extra = {}) {
  const cols = ['workspace_id', 'project_id', 'job_id', 'kind', 'said', 'next_action', 'source'];
  const vals = [scope.workspaceId, scope.projectId, jobId, kind, String(said || '').slice(0, 2000), str(extra.next_action, { max: 255, label: 'Next action' }), extra.source || 'app'];
  if (kind === logPrivacy.KIND || extra.commission_id != null || extra.subject_worker_id != null) { cols.push('commission_id', 'subject_worker_id'); vals.push(idOrNull(extra.commission_id), idOrNull(extra.subject_worker_id)); }
  await db.run(`INSERT INTO field_log (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(',')})`, vals);
}

// Deadlocks are possible when two first jobs of a year race for the sequence row, and on MariaDB 11.8 (snapshot isolation)
// the second of two jobs created at once meets ER_CHECKREAD 1020 when it bumps field_job_seq after its first reads. Both
// ask for the transaction to be restarted (crm/store.js txRetry). A restarted attempt rolled back its sequence bump, so Job
// IDs stay unique and the sequence stays gap-free.
export const retryTx = (fn, tries) => txRetry(fn, tries);
async function allocateCode(db, scope, name) {
  // ---- r13-field ---- JN #18: a project Job ID template (src/field/jobs-org.js) replaces the built-in pattern for NEW
  // jobs only; imported and sheet-synced IDs never reach here (they carry their own job_code).
  const templated = await org.templatedJobCode(db, scope, name);
  if (templated) return templated;
  // ---- end r13-field ----
  const { yy } = businessDay();
  await db.run('INSERT INTO field_job_seq (project_id, yy, last_n) VALUES (?,?,1) ON DUPLICATE KEY UPDATE last_n = last_n + 1', [scope.projectId, yy]);
  const { last_n: n } = await db.get('SELECT last_n FROM field_job_seq WHERE project_id=? AND yy=?', [scope.projectId, yy]);
  return `${pad(yy)}-${pad(n)}-${lastNameOf(name)}`;
}
// An imported or typed Job ID like 26-91-Marigold moves the sequence past 91 so new IDs never reuse a number.
export async function bumpSeq(db, scope, code) { // exported for src/crm/move-project.js
  // Legacy forms count too: 2026-001-Name (yy 26, n 1) and '26-41- Name Name'. Numbers over 4 digits are not job numbers.
  const m = String(code).match(/^\s*(\d{2}|\d{4})-\s*(\d+)/);
  if (!m || m[2].length > 4) return;
  await db.run('INSERT INTO field_job_seq (project_id, yy, last_n) VALUES (?,?,?) ON DUPLICATE KEY UPDATE last_n = GREATEST(last_n, VALUES(last_n))', [scope.projectId, Number(m[1].slice(-2)), Number(m[2])]);
}
// 104: the live statuses of a job's workflow (hidden ones included: still valid move targets), or every live status
// of the project when the job has no workflow yet; STATUSES before the project is seeded.
async function statusRows(db, scope, workflowId) {
  const rows = await boards.statusesOf(db, scope, workflowId || null);
  return rows.length ? rows : STATUSES.map(label => ({ label, key: boards.slugOf(label), kind: 'open', allowed_roles: null }));
}
const labelsOf = rows => rows.map(r => r.label);
// 104: the active statuses of a project in board order (default workflow first), each with key, label, kind, color,
// journey_step, hidden and workflow_id. Seeds the Default workflow on first call. projectId overrides scope.projectId.
export async function listStatuses(scope, projectId = scope.projectId) {
  const sc = { ...scope, projectId };
  await boards.ensureWorkflows(sc);
  const rows = await q(`SELECT s.* FROM field_statuses s JOIN field_workflows w ON w.id=s.workflow_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.archived_at IS NULL AND w.archived_at IS NULL ORDER BY w.is_default DESC, w.id, s.sort, s.id`, [sc.workspaceId, sc.projectId]);
  return rows.map(r => ({ id: r.id, workflow_id: r.workflow_id, key: r.key, label: r.label, kind: r.kind, color: r.color, sort: Number(r.sort), journey_step: r.journey_step, builtin: Number(r.builtin), hidden: Number(r.hidden) }));
}
// 104: after the transaction commits, geocode the job's address (never awaited; a miss lands in the Job Log as
// 'system'). Only when the geocoder is switched on (jobs-org geocodeEnabled, GEOCODE_ENABLED=1).
function geocodeLater(db, scope, jobId) {
  if (!org.geocodeEnabled()) return;
  const go = () => org.geocodeJob(scope, jobId).catch(() => {});
  if (typeof db.after === 'function') db.after(go); else go();
}
async function ownedContact(db, scope, id) {
  const row = await db.get('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Contact not found');
  return row;
}
// A customer picked on the job page: this project's contact, not an archived, deleted or merged one.
async function jobContact(db, scope, id) {
  const row = await db.get('SELECT id, name, archived_at, deleted_at, merged_into_id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!row || row.deleted_at) fail(404, 'Contact not found');
  if (row.merged_into_id) fail(409, 'That customer was merged into another contact. Pick that contact.');
  if (row.archived_at) fail(409, 'That customer is archived. Restore them on Contacts first.');
  return row;
}
// Find or create, same rule as a new job: an email matches that contact, otherwise the name, otherwise a new contact.
// A typed address (the Change-customer form) lands on a contact this call creates; an existing contact keeps its own.
async function customerFromName(db, scope, input) {
  const name = str(input.customer_name, { max: 160, min: 1, label: 'Customer name' });
  const email = str(input.customer_email, { max: 254, label: 'Email' }).toLowerCase();
  const found = email
    ? await db.get('SELECT id, name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId, email])
    : await db.get('SELECT id, name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND name=? AND archived_at IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, name]);
  if (found) return found;
  const created = await createContact(db, scope, { name, email, phone: input.customer_phone, source: 'field' });
  const address = str(input.customer_address, { max: 300, label: 'Address' });
  if (address) {
    await db.run('UPDATE crm_contacts SET address_line1=? WHERE id=? AND workspace_id=?', [address, created.id, scope.workspaceId]);
    created.address_line1 = address;
  }
  return created;
}
// null when this save is not changing the customer. contact_id wins over a typed new name.
// { same: true } when the target already IS this job's customer: an ordinary save treats that as no
// change, the dedicated Change-customer path refuses it so a no-op never looks like a save.
async function resolveJobCustomer(db, scope, row, input) {
  const idSent = input.contact_id !== undefined && String(input.contact_id).trim() !== '';
  const nameSent = input.customer_name !== undefined && String(input.customer_name).trim() !== '';
  if (!idSent && !nameSent) return null;
  const contact = idSent ? await jobContact(db, scope, input.contact_id) : await customerFromName(db, scope, input);
  if (Number(contact.id) === Number(row.contact_id)) return { same: true, id: Number(contact.id), name: contact.name };
  const prev = row.contact_id ? await db.get('SELECT name FROM crm_contacts WHERE id=? AND workspace_id=?', [row.contact_id, scope.workspaceId]) : null;
  return { id: Number(contact.id), name: contact.name, from: prev?.name || '(none)' };
}
// Typeahead on the job page. Names, phones and emails of this project's live contacts only.
export async function searchJobCustomers(scope, query) {
  const term = String(query || '').trim().slice(0, 80);
  let where = 'workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND archived_at IS NULL';
  const args = [scope.workspaceId, scope.projectId];
  if (term) {
    where += ' AND (name LIKE ? OR email LIKE ? OR phone LIKE ? OR company LIKE ?)';
    const s = `%${term.replace(/[%_\\]/g, '')}%`;
    args.push(s, s, s, s);
  }
  const rows = await q(`SELECT id, name, email, phone, company FROM crm_contacts WHERE ${where} ORDER BY name, id LIMIT 20`, args);
  return rows.map(r => ({ id: Number(r.id), name: r.name || '', email: r.email || '', phone: r.phone || '', company: r.company || '' }));
}
async function lockJob(db, scope, jobId, { access = true } = {}) {
  const row = await db.get('SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Job not found');
  if (access) await requireJobAccess(scope, row.id, 'Job not found', db); // BUG-002: an unassigned job is a 404 for an assigned-only role (read in this transaction)
  if (row.deleted_at) fail(409, 'This job is in the trash. Restore it first.'); // jobs-org (095): trash
  if (row.archived_at) fail(409, 'This job is archived.');
  return row;
}
const SOURCES = ['app', 'import', 'chat', 'sheet', 'journey']; // journey (140): a write made by the CRM ↔ Field sync
function sourceOf(input) {
  const s = input.source ?? 'app';
  if (!SOURCES.includes(s)) fail(400, `Source must be one of: ${SOURCES.join(', ')}`);
  return s;
}

// RX-w1-15: the caller may name how the job was made (input.creation_source); else an import or sheet-sync row is 'import'; a job made
// during a REST API v1 or MCP call is 'api' (the call's context says so, which covers a deal won, a confirmed chat card, a Concierge move
// and the property-management jobs without each of them passing it); anything else is 'user'.
const creationSourceFor = (input, source) => creationSourceOf(input.creation_source, source === 'import' || source === 'sheet' ? 'import' : currentContext().via === 'api' ? 'api' : 'user');

// opts.legacyCode is only ever set by the sheet importer (never from a request body): any non-empty Job ID is kept as written.
export async function createJob(db, scope, input, opts = {}) {
  const source = sourceOf(input);
  const contact = input.contact_id ? await ownedContact(db, scope, input.contact_id) : await customerFromName(db, scope, input);
  let opportunityId = null;
  if (input.opportunity_id) {
    const deal = await db.get('SELECT id FROM crm_opportunities WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.opportunity_id, 'Deal'), scope.workspaceId, scope.projectId]);
    if (!deal) fail(404, 'Deal not found');
    opportunityId = deal.id;
  }
  // 104: the job's workflow: the one asked for, else the one matching its type, else the project's default.
  const lists = await listsForSource(db, scope, source); // sheet-dropdowns
  const wf = await boards.workflowFor(db, scope, { workflow_id: input.workflow_id, type: input.type ? pick(input.type, typeLabels(lists), 'Type') : '' });
  const wfLabels = labelsOf(await statusRows(db, scope, wf?.id));
  const f = jobFields(input, {}, wfLabels, lists);
  // BUG-053 (r11-jobs): a job made in the app (or by chat) never lands in "No status": a blank or missing status takes
  // the workflow's first status. Sheet and import rows keep what the sheet says (blank stays blank there).
  if (source !== 'import' && source !== 'sheet' && (input.status === undefined || String(input.status).trim() === '') && wfLabels.length) f.status = wfLabels[0];
  if (!f.date_received && source !== 'import' && source !== 'sheet') f.date_received = today(); // 114: a sheet row keeps its blank date
  let code;
  if (input.job_code) {
    code = str(input.job_code, { max: 40, min: 1, label: 'Job ID' });
    if (!opts.legacyCode && !CODE.test(code)) fail(400, 'Job ID must look like 26-92-Smith');
    if (await db.get('SELECT id FROM field_jobs WHERE project_id=? AND job_code=?', [scope.projectId, code])) fail(409, `Job ${code} already exists`);
    await bumpSeq(db, scope, code);
  } else code = await allocateCode(db, scope, contact.name);
  const cols = Object.keys(f);
  let r;
  try {
    r = await db.run(
      `INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id, opportunity_id, updated_by, workflow_id, creation_source, status_changed_at, ${cols.join(', ')}) VALUES (?,?,?,?,?,?,?,?,NOW(3),${cols.map(() => '?').join(',')})`,
      [scope.workspaceId, scope.projectId, code, contact.id, opportunityId, source, wf?.id ?? null, creationSourceFor(input, source), ...cols.map(c => f[c])]);
  } catch (e) {
    // A racing insert of the same Job ID or deal: a statement-level error, so the caller's transaction or
    // savepoint is intact and the import rejects just this row.
    if (e.errno === 1062) fail(409, 'That Job ID (or deal) already has a job.');
    throw e;
  }
  // Roofr L5 (RX-w1-19, RX-w6-49): every new job starts with the company's default folders (Settings > Company).
  for (const name of (await getProfile(scope.workspaceId, { db })).default_job_folders || []) {
    await db.run('INSERT INTO field_job_folders (workspace_id, project_id, job_id, name) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, r.insertId, name]);
  }
  await writeLog(db, scope, r.insertId, 'new_job', input.said || `New job ${code} for ${contact.name}${f.price_cents != null ? `, ${money(f.price_cents)}` : ''}`, { source });
  await activity(db, scope, 'field.job.created', r.insertId, code);
  await queueSync(db, scope, 'job', r.insertId, { source });
  // BQ-31 (r11-jobs): a pin from "Use my location" (or typed) on the new-job form is kept as a manual pin, not geocoded.
  const pin = source === 'import' || source === 'sheet' ? null : org.pinOf(input);
  if (pin) await db.run("UPDATE field_jobs SET lat=?, lng=?, geocode_precision='manual', geocoded_at=NOW() WHERE id=?", [pin.lat, pin.lng, r.insertId]);
  else if (f.address) geocodeLater(db, scope, r.insertId);
  await journeySync.afterJobChange(db, scope, r.insertId); // journey: the job's deal (created here when it has none)
  const { mintJobCode } = await import('./roofr-bulk-and-ids.js');
  const structuredCode = await mintJobCode(scope, r.insertId, { db });
  const made = await db.get('SELECT * FROM field_jobs WHERE id=?', [r.insertId]);
  made.structured_job_code = structuredCode;
  // R-09 Speed-to-Lead: a hand-created job is a new lead. Bulk imports and
  // sheet syncs are not (they would flood the owner with drafts). Fails open —
  // automations must never break the job write itself.
  if (source !== 'import' && source !== 'sheet') {
    try {
      await emitEvent(db, scope, 'job.created', { contactId: contact.id, jobId: Number(r.insertId) }, {
        job_id: Number(r.insertId),
        job_code: code,
        contact_id: Number(contact.id),
        customer_name: contact.name || '',
        customer_phone: input.customer_phone ? String(input.customer_phone) : null,
        service: f.type || '',
        area: f.address || '',
        status: f.status || '',
      });
    } catch { /* automations never break the write */ }
  }
  if (f.sales_rep || f.crew) await (await jobPeople()).reconcileText(db, scope, made); // R5a: typed names become the job's people list
  // G-09: every job creation lands on the spine — including the G-08 voice receptionist's
  // Needs Bid jobs, which are created through createJobTx, so voice intake joins the same
  // context with no receptionist change.
  await spineAppend(db, scope, 'job.created', Number(r.insertId), { job_id: Number(r.insertId), job_code: code, contact_id: Number(contact.id), status: f.status || '', source, creation_source: creationSourceFor(input, source) });
  return made;
}
export const createJobTx = (scope, input) => retryTx(db => createJob(db, scope, input));

// Moving into Completed stamps Date Completed with today when it is blank. Used by moveJob and the Overview save.
function completedOn(prevStatus, status, date) {
  return status === 'Completed' && prevStatus !== 'Completed' && !date ? today() : date;
}

export async function updateJob(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const row = await lockJob(db, scope, input.job_id);
    // F1/B14: the revision token is a contract for callers that hold one (pages, autosave,
    // bulk edits pass it and still get the 409 on a stale copy). Callers that cannot know it
    // (API/chat updates) omit it and update the row locked above — before this, every such
    // update 409'd with 'This job changed' even on a fresh read.
    if (input.revision != null && input.revision !== '' && row.revision !== Number(input.revision)) fail(409, 'This job changed. Refresh before saving.');
    // 104: a job may move to another workflow; its status is then checked against that workflow's list.
    let workflowId = row.workflow_id;
    if (input.workflow_id !== undefined && input.workflow_id !== '' && Number(input.workflow_id) !== Number(row.workflow_id ?? 0)) workflowId = (await boards.workflowFor(db, scope, { workflow_id: input.workflow_id })).id;
    const statuses = await statusRows(db, scope, workflowId);
    const f = jobFields(input, row, labelsOf(statuses), await listsForSource(db, scope, source)); // sheet-dropdowns
    const sentCompleted = f.date_completed;
    f.date_completed = completedOn(row.status, f.status, f.date_completed);
    // One Job Log line per change, as sheet-sync applyJobChanges does: a status move is its own 'status' line (speed to
    // lead reads it), so `changes` holds everything else and the update_job line is written only when something remains.
    const statusChanged = (f.status ?? '') !== (row.status ?? '');
    // A Date Completed stamped by the move into Completed (not typed) belongs to that status line, as in moveJob.
    const changes = changesOf(row, f, f.date_completed !== sentCompleted ? ['status', 'date_completed'] : 'status');
    if (workflowId !== row.workflow_id) {
      // realty field RF4: a Turn job stays on the Turn board while its turnover is open (the board's Ready gate is the rule).
      await (await pmTurns()).refuseOpenTurnover(db, scope, row.id, 'moved to another workflow');
      changes.push(`Workflow: ${row.workflow_id ?? '(default)'} → ${workflowId}`);
    }
    // The Overview form (and any caller that sends price / price_cents) means that amount. A picked bid with a
    // different amount would keep winning in jobMoney, Job Profit, contract value and commissions.
    const priceSent = input.price !== undefined || input.price_cents !== undefined;
    const released = priceSent && source !== 'sheet' ? await releasePickedBid(db, scope, row.id, f.price_cents) : [];
    // A picked contact, or a new name, replaces field_jobs.contact_id. The overview form sends neither, so a field
    // save does not clear the customer. The sheet does not send them either (a sheet edit never reassigns a contact).
    let customer = source === 'sheet' ? null : await resolveJobCustomer(db, scope, row, input);
    if (customer?.same) {
      if (input.customer_change) fail(409, `${customer.name} is already this job's customer.`);
      customer = null;
    }
    if (!changes.length && !statusChanged && !released.length && !customer) return row;
    if (statusChanged && !(await boards.statusAllowed(db, scope, statuses.find(st => st.label === f.status)))) fail(403, `Your role cannot move a job into ${f.status}.`);
    if (statusChanged) await requireClearStage(db, scope, row.id, f.status);
    if (changes.length || statusChanged || customer) {
      const cols = Object.keys(f);
      const contactSql = customer ? ', contact_id=?' : '';
      const contactArgs = customer ? [customer.id] : [];
      await db.run(`UPDATE field_jobs SET ${cols.map(c => `${c}=?`).join(', ')}${contactSql}, workflow_id=?, ${statusChanged ? 'status_changed_at=NOW(3), ' : ''}revision=revision+1, updated_by=? WHERE id=? AND workspace_id=? AND project_id=?`, [...cols.map(c => f[c]), ...contactArgs, workflowId, source, row.id, scope.workspaceId, scope.projectId]);
      if (customer && row.opportunity_id) await db.run('UPDATE crm_opportunities SET contact_id=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [customer.id, row.opportunity_id, scope.workspaceId, scope.projectId]);
    } else {
      await db.run('UPDATE field_jobs SET revision=revision+1, updated_by=? WHERE id=? AND workspace_id=? AND project_id=?', [source, row.id, scope.workspaceId, scope.projectId]);
    }
    if (f.sales_rep !== row.sales_rep || f.crew !== row.crew) await (await jobPeople()).reconcileText(db, scope, { ...row, ...f }); // R5a: a typed Sales Rep / Crew becomes the people list
    const notes = [];
    if (input.said) notes.push(String(input.said));
    else if (changes.length) notes.push(changes.join('; '));
    if (customer) notes.push(`Customer: ${customer.from} → ${customer.name}`);
    for (const pick of released) notes.push(bidReleasedSaid(pick));
    if (notes.length) await writeLog(db, scope, row.id, 'update_job', notes.join('; '), { source });
    // (The customer change is already in that entry — "Customer: A → B" — the Job Log line the
    // Classic page has always written, verified live in audit pass B. No second note is written.)
    if (statusChanged) await writeLog(db, scope, row.id, 'status', `Status: ${row.status || '(blank)'} → ${f.status || '(blank)'}`, { source }); // Speed to lead reads the first 'status' line
    await activity(db, scope, 'field.job.updated', row.id, row.job_code);
    await queueSync(db, scope, 'job', row.id, { source });
    if (statusChanged || (customer && !row.opportunity_id)) await journeySync.afterJobChange(db, scope, row.id); // journey
    if (statusChanged) await (await pmTurns()).followTurnJob(db, scope, row.id, f.status); // realty field RF4: no-op without a turnover
    if (f.address && f.address !== row.address) geocodeLater(db, scope, row.id);
    return db.get('SELECT * FROM field_jobs WHERE id=?', [row.id]);
  });
}

// Change customer (owner, Dec 20, 2026): the dedicated reassignment behind the job page's Change
// control, the Quick View and the ROS job screens — for a job recorded under whoever sent the lead
// (a sub) that has to move to the actual client. A target is required: an existing contact_id, or a
// new customer's name (phone/email/address ride along onto the created contact). Picking the person
// already on the job is refused (updateJob, customer_change). The job code never changes — it is the
// stable ref; only contact_id moves, the display name follows the contact everywhere (board, lists,
// detail), and the linked deal follows as in updateJob.
export async function changeCustomer(scope, input) {
  const idSent = input.contact_id !== undefined && String(input.contact_id).trim() !== '';
  const nameSent = input.customer_name !== undefined && String(input.customer_name).trim() !== '';
  if (!idSent && !nameSent) fail(400, 'Pick an existing customer or enter a new one.');
  return updateJob(scope, { ...input, customer_change: true });
}

export async function moveJob(scope, input) {
  return retryTx(db => moveJobIn(db, scope, input)); // journey (140): the job hook locks the deal too; retry a deadlock
}
// 106: the same move inside a caller's transaction (a workflow step commits it with its step log row). `said`
// (code only, never a request field) replaces the Job Log line.
export async function moveJobIn(db, scope, input, { said, fromAr = false, destinationWorkflow, expectedWorkflow } = {}) {
  const source = sourceOf(input);
  if (input.status == null || String(input.status).trim() === '') fail(400, 'Status is required');
  const row = await lockJob(db, scope, input.job_id);
  if (expectedWorkflow !== undefined && Number(expectedWorkflow) !== Number(row.workflow_id)) fail(409, 'The job changed workflows. Refresh before moving it.');
  const workflowId = destinationWorkflow ?? row.workflow_id;
  const statuses = await statusRows(db, scope, workflowId);
  const status = pick(input.status, labelsOf(statuses), 'Status');
  if (row.status !== String(input.expected_status ?? '')) fail(409, 'Status changed. Refresh before moving this job.');
  if (row.status === status && Number(workflowId) === Number(row.workflow_id)) return row;
  if (!(await boards.statusAllowed(db, scope, statuses.find(st => st.label === status)))) fail(403, `Your role cannot move a job into ${status}.`);
  await requireClearStage(db, scope, row.id, status);
  const completed = completedOn(row.status, status, fmtDate(row.date_completed));
  await db.run('UPDATE field_jobs SET status=?, workflow_id=?, date_completed=?, status_changed_at=NOW(3), revision=revision+1, updated_by=? WHERE id=? AND workspace_id=? AND project_id=?', [status, workflowId, completed, source, row.id, scope.workspaceId, scope.projectId]);
  await writeLog(db, scope, row.id, 'status', said || `Status: ${row.status || '(blank)'} → ${status}`, { source });
  // Paid on the board settles the job's open A/R lines in full, so A/R and Books agree with the board. A move that
  // came from A/R (fromAr) already did that.
  if (!fromAr && isPaidStatus(statuses.find(st => st.label === status))) await settleJobAr(db, scope, row.id, { source });
  await (await pmTurns()).followTurnJob(db, scope, row.id, status); // realty field RF4: no-op without a turnover
  await journeySync.afterJobChange(db, scope, row.id); // journey: no-op when this move came from a deal (sync flag set)
  await queueSync(db, scope, 'job', row.id, { source });
  await notifyJobStatus(db, scope, row, status); // jn107
  // Workflow trigger job.status (Roofr plan 3). Payload agreed with the JobNimbus lane: { job_id, contact_id, from, to }.
  await emitEvent(db, scope, 'job.status', row.contact_id ?? null, { job_id: Number(row.id), contact_id: row.contact_id == null ? null : Number(row.contact_id), from: row.status, to: status });
  // G-09: the move lands on the job's spine stream; a move into a Scheduled status is
  // also the dispatch step of the lifecycle, so it gets its own event type.
  await spineAppend(db, scope, 'job.moved', Number(row.id), { job_id: Number(row.id), contact_id: row.contact_id == null ? null : Number(row.contact_id), from: row.status, to: status });
  if (status === 'Scheduled') await spineAppend(db, scope, 'dispatch.scheduled', Number(row.id), { job_id: Number(row.id), status });
  return db.get('SELECT * FROM field_jobs WHERE id=?', [row.id]);
}

// Paid ↔ A/R sync. A status is "paid" by its journey step (builtin Paid, or a custom status on that step); before the
// project is seeded (no journey steps) the builtin label decides.
const isPaidStatus = (st) => !!st && (st.journey_step ? st.journey_step === 'paid' : st.label === 'Paid');
const isInvoicedStatus = (st) => !!st && (st.journey_step ? st.journey_step === 'invoiced' : st.label === 'Invoiced');
// Board → A/R: every A/R line on the job with an invoice amount and less paid than that amount is marked paid in full.
// Lines with no amount are left alone (nothing to pay). Each change posts to Books and is written to the Job Log.
async function settleJobAr(db, scope, jobId, { source }) {
  const open = await db.all('SELECT * FROM field_ar WHERE job_id=? AND workspace_id=? AND project_id=? AND amount_cents IS NOT NULL AND paid_cents < amount_cents FOR UPDATE', [jobId, scope.workspaceId, scope.projectId]);
  for (const ar of open) {
    await db.run('UPDATE field_ar SET paid_cents=amount_cents WHERE id=? AND workspace_id=? AND project_id=?', [ar.id, scope.workspaceId, scope.projectId]);
    await books.arPosted(db, scope, ar.id);
    await writeLog(db, scope, jobId, 'update_job', `A/R: ${ar.invoice_no || '#' + ar.id} paid ${money(ar.amount_cents)} (job moved to Paid)`, { source });
    await queueSync(db, scope, 'ar', ar.id, { source });
  }
  return open.length;
}
// A/R → board: when every A/R line with an amount is paid in full, the job moves to its workflow's Paid status; when a
// line is marked unpaid on a Paid job, it moves back to Invoiced. A role that may not move into that status leaves the
// board as it is (the A/R change still stands).
async function followArOnBoard(db, scope, job, { source }) {
  const lines = await db.all('SELECT amount_cents, paid_cents FROM field_ar WHERE job_id=? AND workspace_id=? AND project_id=? AND amount_cents IS NOT NULL', [job.id, scope.workspaceId, scope.projectId]);
  const allPaid = lines.length > 0 && lines.every(l => Number(l.paid_cents) >= Number(l.amount_cents));
  const statuses = await statusRows(db, scope, job.workflow_id);
  const current = statuses.find(st => st.label === job.status);
  const target = allPaid ? (isPaidStatus(current) ? null : statuses.find(isPaidStatus)) : (isPaidStatus(current) ? statuses.find(isInvoicedStatus) : null);
  if (!target) return null;
  try {
    return await moveJobIn(db, scope, { job_id: job.id, status: target.label, expected_status: job.status, source }, { said: `Status: ${job.status || '(blank)'} → ${target.label} (${allPaid ? 'all A/R paid' : 'A/R marked unpaid'})`, fromAr: true });
  } catch (e) { if (e.statusCode === 403) return null; throw e; }
}

// jn107: a status move notifies the users assigned to the job (field_job_assignments, 096), not the mover.
async function notifyJobStatus(db, scope, row, status) {
  const direct = (await db.all('SELECT user_id FROM field_job_assignments WHERE job_id=? AND workspace_id=? AND user_id IS NOT NULL', [row.id, scope.workspaceId]).catch(() => [])).map((r) => r.user_id);
  const people = await (await jobPeople()).userIdsOnJob(db, scope, row.id).catch(() => []); // R5a: every login listed on the job hears about it
  const ids = [...new Set([...direct, ...people])].filter((id) => id !== scope.userId);
  if (ids.length) await notify(scope, ids, { kind: 'job_status', title: `${row.job_code}: ${row.status || '(blank)'} → ${status}`, url: `/field/job?project=${scope.projectId}&job=${row.id}` }, { db });
}

// Stress #20 (owner decision, Dec 8): a job with recorded payments or a paid invoice can
// never be trashed or archived — the money trail stays on the board. Hard 409 with the
// machine code cannot_trash_paid_job, from both trashJob (jobs-org.js) and archiveJobIn.
export async function assertJobNotPaid(db, scope, job) {
  const ar = await db.get('SELECT COALESCE(SUM(paid_cents),0) AS paid FROM field_ar WHERE job_id=? AND workspace_id=?', [job.id, scope.workspaceId]);
  const inv = await db.get("SELECT COUNT(*) AS n FROM crm_documents WHERE field_job_id=? AND workspace_id=? AND kind='invoice' AND (paid_cents > 0 OR status='paid')", [job.id, scope.workspaceId]);
  if (Number(ar?.paid || 0) > 0 || Number(inv?.n || 0) > 0) {
    throw Object.assign(new CrmError(409, `${job.job_code} has recorded payments or a paid invoice, so it can't be trashed or archived. Paid jobs stay on the board so the money trail is never lost.`), { code: 'cannot_trash_paid_job' });
  }
}

export const archiveJob = (scope, input) => tx(db => archiveJobIn(db, scope, input));
export async function archiveJobIn(db, scope, input) {
  const source = sourceOf(input);
  const row = await lockJob(db, scope, input.job_id);
  await assertJobNotPaid(db, scope, row);
  await (await pmTurns()).refuseOpenTurnover(db, scope, row.id, 'archived');
  await db.run('UPDATE field_jobs SET archived_at=NOW(), revision=revision+1 WHERE id=?', [row.id]);
  await writeLog(db, scope, row.id, 'update_job', `Archived ${row.job_code}`, { source });
  return { id: row.id };
}

// Board filters (104): status (any label), type, sales_rep / crew (contains), from / to on Date Recieved, workflow
// (its id; jobs with no workflow count as the project's default), archived=1 to include archived jobs.
export async function listJobs(scope, input = {}) {
  let where = 'j.workspace_id=? AND j.project_id=?';
  const args = [scope.workspaceId, scope.projectId];
  if (!input.archived) where += ' AND j.archived_at IS NULL';
  where += await boards.notTrashed('j'); // 095 trash, when present
  if (input.search) {
    // Word search (Dec 14 2026): one case-insensitive substring across the fields a person would
    // remember a job by — customer, job code, address, type and the description — so "hvac" finds
    // every job that references it. Feeds both the Classic board (?search=) and ROS jobs (?q=).
    const term = `%${String(input.search).slice(0, 160)}%`;
    where += ' AND (j.job_code LIKE ? OR jc.job_code LIKE ? OR j.address LIKE ? OR c.name LIKE ? OR j.type LIKE ? OR j.description LIKE ?)';
    args.push(term, term, term, term, term, term);
  }
  if (input.status) { where += ' AND j.status=?'; args.push(String(input.status).slice(0, 20)); }
  if (input.type) { where += ' AND j.type=?'; args.push(str(input.type, { max: 40, label: 'Type' })); } // sheet-dropdowns: a filter takes any Type label the sheet lists
  for (const k of ['sales_rep', 'crew']) if (input[k]) { where += ` AND j.${k} LIKE ?`; args.push(`%${String(input[k]).slice(0, 120)}%`); }
  if (input.from) { where += ' AND j.date_received >= ?'; args.push(dateOf(input.from, 'From')); }
  if (input.to) { where += ' AND j.date_received <= ?'; args.push(dateOf(input.to, 'To')); }
  if (input.workflow) {
    const wid = idOf(input.workflow, 'Workflow');
    if (input.default_workflow && Number(input.default_workflow) === wid) { where += ' AND (j.workflow_id=? OR j.workflow_id IS NULL)'; args.push(wid); } else { where += ' AND j.workflow_id=?'; args.push(wid); }
  }
  const only = await jobFilterSql(scope, 'j.id'); // BUG-002: assigned-only roles list their assigned jobs only
  return q(`SELECT j.*, jc.job_code AS structured_job_code, c.name AS customer_name, c.phone AS customer_phone FROM field_jobs j LEFT JOIN field_job_codes jc ON jc.field_job_id=j.id AND jc.project_id=j.project_id AND jc.workspace_id=j.workspace_id LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE ${where}${only.sql} ORDER BY j.updated_at DESC, j.id DESC LIMIT 500`, [...args, ...only.args]);
}

// A typed Repair Price replaces a picked bid only when it is a real amount and it is not that option's amount.
// Blank does not: clearing Repair Price leaves the picked option as the job's price. jobMoney stays bid-first;
// updateJob and the sheet pull call releasePickedBid so a manual (or sheet) price is what the KPIs show.
export function repairPriceOverridesBid(pickedCents, repairCents) {
  if (repairCents == null || pickedCents == null) return false;
  return Number(pickedCents) !== Number(repairCents);
}
export function bidReleasedSaid(pick) {
  return `Bid option "${pick.label}" (${money(pick.amount_cents)}) is no longer the price; the Repair Price is`;
}
// Clears every picked option whose amount is not the new Repair Price. Returns those options (for the Job Log).
export async function releasePickedBid(db, scope, jobId, priceCents) {
  const picks = await db.all('SELECT id, label, amount_cents FROM field_bids WHERE job_id=? AND workspace_id=? AND picked=1 ORDER BY id', [jobId, scope.workspaceId]);
  const released = picks.filter(p => repairPriceOverridesBid(p.amount_cents, priceCents));
  if (!released.length) return [];
  await db.run(`UPDATE field_bids SET picked=0 WHERE workspace_id=? AND id IN (${released.map(() => '?').join(',')})`, [scope.workspaceId, ...released.map(p => p.id)]);
  return released;
}

// One job's money, the single calculation behind the Job page KPIs (readJob totals) and every Job Profit row (BUG-010).
// Inputs are already-summed cents: picked_cents (picked bid option), job_price_cents (Repair Price), costs_cents (Job
// Costing materials + sub labor + employee labor), ap_cents (bills on the job), received_cents / billed_cents (A/R paid /
// billed) and the job status. Price = picked bid, else Repair Price, else the A/R total; total cost = costs + A/P;
// gross profit = price - total cost; outstanding = price - received on sold jobs only. A Repair Price the owner typed
// (or the Roofing Books cell) wins by clearing the pick first, not by changing this order.
// r11-jobs: labor_cost_cents (tracked time x worker rate) and co_cents (signed change orders) add the BUG-017 / BUG-019
// lines beside the existing ones, which do not change: gross profit after tracked labor, a negative-margin flag, and the
// contract value after change orders (price + signed CO deltas, the same rule the proposal pages use).
export function jobMoney({ picked_cents = null, job_price_cents = null, costs_cents = 0, ap_cents = 0, received_cents = 0, billed_cents = 0, status = null, labor_cost_cents = 0, co_cents = 0 } = {}) {
  const billed = Number(billed_cents) || 0;
  const [price, price_source] = picked_cents != null ? [Number(picked_cents), 'bid'] : job_price_cents != null ? [Number(job_price_cents), 'job'] : billed > 0 ? [billed, 'ar'] : [null, null];
  const costs = Number(costs_cents) || 0; const ap = Number(ap_cents) || 0; const received = Number(received_cents) || 0;
  const total_cost = costs + ap;
  const gross_profit = price == null ? null : price - total_cost;
  const sold = isSold(status);
  const labor = Number(labor_cost_cents) || 0; const co = Number(co_cents) || 0;
  const afterLabor = gross_profit == null ? null : gross_profit - labor;
  return {
    sold, price_cents: price, price_source, needs_price: price == null, received_cents: received, billed_cents: billed,
    costs_cents: costs, ap_cents: ap, total_cost_cents: total_cost, gross_profit_cents: gross_profit,
    // Margin is a share of the price, so it is only a number when there is a price to share (null, never 0 or Infinity).
    margin_pct: price ? Math.round((gross_profit / price) * 1000) / 10 : null,
    // A quote or a canceled job owes nothing: outstanding is only a number on sold jobs with a price.
    outstanding_cents: price == null || !sold ? null : price - received,
    // BUG-017: tracked labor taken out as well (Job Costing's Employee Labor stays in total cost; both are shown).
    labor_cost_cents: labor, gross_profit_after_labor_cents: afterLabor, margin_after_labor_pct: price ? Math.round((afterLabor / price) * 1000) / 10 : null,
    negative_margin: (gross_profit != null && gross_profit < 0) || (afterLabor != null && afterLabor < 0),
    // BUG-019: price + signed change orders. Null only when there is no price and no signed change order.
    co_cents: co, contract_cents: price == null && !co ? null : (price || 0) + co,
  };
}
// Job page totals. revenue / spent / billed / balance_due are the Job Costing tab's own line sums (kept for the sheet
// importer and older callers); money is jobMoney() over the job's money sums, which is what the Job page KPIs show
// (BUG-010). The sums come from jobSums() in SQL, the same per-table sums the Job Profit query makes, so a job with
// more lines than the page lists (LIMIT 200) still agrees with its Job Profit row.
function totalsOf(costs, ar, { job = null, sums = null } = {}) {
  const sum = (rows, k) => rows.reduce((a, r) => a + Number(r[k] || 0), 0);
  const revenue = sum(costs, 'revenue_cents');
  const spent = sum(costs, 'materials_cents') + sum(costs, 'sub_labor_cents') + sum(costs, 'employee_labor_cents');
  const billed = sum(ar, 'amount_cents');
  const money = jobMoney({ ...(sums || {}), job_price_cents: job?.price_cents ?? null, status: job?.status ?? null });
  return { revenue, spent, gross_profit: revenue - spent, billed, balance_due: billed - sum(ar, 'paid_cents'), money };
}
// BUG-019: signed change orders on the job's proposals, read from field_change_orders directly (params: job id, workspace).
const SIGNED_CO_SQL = `(SELECT COALESCE(SUM(co.delta_cents), 0) FROM field_change_orders co JOIN field_proposals fp ON fp.id=co.proposal_id AND fp.workspace_id=co.workspace_id WHERE fp.job_id=? AND co.workspace_id=? AND co.status='signed')`;
// Roofr click walk 11/01: a CRM invoice on the job counts as billed and received, the same union as the A/R page (src/books/open-items.js).
const JOB_INVOICE = "field_job_id=? AND workspace_id=? AND project_id=? AND kind='invoice' AND status NOT IN ('draft','void')";
// One job's money sums, table by table, exactly as jobProfit() sums them (picked bid, costing, A/P, A/R paid / billed).
async function jobSums(scope, jobId) {
  const w = 'job_id=? AND workspace_id=? AND project_id=?';
  const a = [jobId, scope.workspaceId, scope.projectId];
  const r = await one(`SELECT
      (SELECT MAX(CASE WHEN picked=1 THEN amount_cents END) FROM field_bids WHERE ${w}) AS picked_cents,
      (SELECT COALESCE(SUM(COALESCE(materials_cents, 0) + COALESCE(sub_labor_cents, 0) + COALESCE(employee_labor_cents, 0)), 0) FROM field_costs WHERE ${w}) AS costs_cents,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM field_ap WHERE ${w}) AS ap_cents,
      ((SELECT COALESCE(SUM(paid_cents), 0) FROM field_ar WHERE ${w}) + (SELECT COALESCE(SUM(paid_cents), 0) FROM crm_documents WHERE ${JOB_INVOICE})) AS received_cents,
      ((SELECT COALESCE(SUM(amount_cents), 0) FROM field_ar WHERE ${w}) + (SELECT COALESCE(SUM(total_cents), 0) FROM crm_documents WHERE ${JOB_INVOICE})) AS billed_cents,
      (SELECT COALESCE(SUM(ROUND(e.minutes * wk.hourly_rate_cents / 60)), 0) FROM field_time_entries e JOIN field_workers wk ON wk.id=e.worker_id WHERE e.job_id=? AND e.workspace_id=? AND e.project_id=? AND e.minutes IS NOT NULL) AS labor_cost_cents,
      ${SIGNED_CO_SQL} AS co_cents`, [...a, ...a, ...a, ...a, ...a, ...a, ...a, ...a, jobId, scope.workspaceId]);
  return { picked_cents: r?.picked_cents == null ? null : Number(r.picked_cents), costs_cents: Number(r?.costs_cents || 0), ap_cents: Number(r?.ap_cents || 0), received_cents: Number(r?.received_cents || 0), billed_cents: Number(r?.billed_cents || 0),
    labor_cost_cents: Number(r?.labor_cost_cents || 0), co_cents: Number(r?.co_cents || 0) };
}
export async function readJob(scope, id) {
  const job = await one(`SELECT j.*, jc.job_code AS structured_job_code, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
      (SELECT COALESCE(SUM(e.minutes),0) FROM field_time_entries e WHERE e.workspace_id=j.workspace_id AND e.project_id=j.project_id AND e.job_id=j.id AND e.ended_at IS NOT NULL) AS actual_minutes,
      (SELECT COUNT(*) FROM crm_tasks t WHERE t.workspace_id=j.workspace_id AND t.project_id=j.project_id AND t.job_id=j.id) AS task_count
    FROM field_jobs j LEFT JOIN field_job_codes jc ON jc.field_job_id=j.id AND jc.project_id=j.project_id AND jc.workspace_id=j.workspace_id LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE j.id=? AND j.workspace_id=? AND j.project_id=?`,
  [idOf(id, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id); // BUG-002
  const by = t => q(`SELECT * FROM ${t} WHERE job_id=? AND workspace_id=? ORDER BY id DESC LIMIT 200`, [job.id, scope.workspaceId]);
  const [bids, costs, ap, ar, log, checklists, time, estimates, sums] = await Promise.all([...['field_bids', 'field_costs', 'field_ap', 'field_ar', 'field_log'].map(by), checklistsForJob(scope, job.id), timeForJob(scope, job.id), boards.documentsForJob(scope, job.id), jobSums(scope, job.id)]);
  for (const l of log) l.when_et = businessTime(l.created_at);
  await logPrivacy.redactLogRows(scope, log); // r12: per-rep commission amounts (Log tab, Timeline, JSON, REST/MCP, Roofr)
  job.actual_minutes = Number(job.actual_minutes);
  job.task_count = Number(job.task_count);
  job.days_in_status = boards.daysInStatus(job.status_changed_at); // 104
  return { job, bids, costs, ap, ar, log, checklists, checklist_progress: progressOf(checklists.flatMap(c => c.items)), time, estimates, totals: totalsOf(costs, ar, { job, sums }) };
}

export async function addBid(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const label = str(input.label, { max: 80, min: 1, label: 'Option name' });
    const amount = centsOf(input.amount, 'Amount');
    if (amount == null) fail(400, 'Amount is required');
    const r = await db.run('INSERT INTO field_bids (workspace_id, project_id, job_id, label, description, amount_cents) VALUES (?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, label, str(input.description, { max: 5000, label: 'Description' }), amount]);
    await writeLog(db, scope, job.id, 'update_job', `Bid option "${label}": ${money(amount)}`, { source });
    return { id: r.insertId, job_id: job.id };
  });
}
export async function pickBid(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const bid = await db.get('SELECT * FROM field_bids WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.bid_id, 'Bid'), scope.workspaceId, scope.projectId]);
    if (!bid) fail(404, 'Bid not found');
    const job = await lockJob(db, scope, bid.job_id);
    await db.run('UPDATE field_bids SET picked = (id = ?) WHERE job_id=? AND workspace_id=?', [bid.id, job.id, scope.workspaceId]);
    await db.run('UPDATE field_jobs SET price_cents=?, revision=revision+1, updated_by=? WHERE id=?', [bid.amount_cents, source, job.id]);
    await writeLog(db, scope, job.id, 'update_job', `Customer picked "${bid.label}": Repair Price ${show('price_cents', job.price_cents)} → ${money(bid.amount_cents)}`, { source });
    await queueSync(db, scope, 'job', job.id, { source });
    return { job_id: job.id, price_cents: Number(bid.amount_cents) };
  });
}

export async function insertCost(db, scope, job, input) {
  const source = sourceOf(input);
  const v = { revenue: centsOf(input.revenue, 'Actual Revenue'), materials: centsOf(input.materials, 'Actual Materials'), sub: centsOf(input.sub_labor, 'Sub Labor'), emp: centsOf(input.employee_labor, 'Employee Labor') };
  if (Object.values(v).every(x => x == null)) fail(400, 'Enter at least one amount');
  const date = input.cost_date === undefined && source !== 'import' ? today() : dateOf(input.cost_date, 'Date');
  const text = str(input.materials_text, { max: 5000, label: 'Material List' });
  const r = await db.run('INSERT INTO field_costs (workspace_id, project_id, job_id, cost_date, revenue_cents, materials_cents, sub_labor_cents, employee_labor_cents, materials_text, source) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, job.id, date, v.revenue, v.materials, v.sub, v.emp, text, source]);
  const parts = [['Actual Revenue', v.revenue], ['Actual Materials', v.materials], ['Sub Labor', v.sub], ['Employee Labor', v.emp]].filter(([, c]) => c != null).map(([l, c]) => `${l} ${money(c)}`);
  const kind = v.revenue != null && v.materials == null && v.sub == null && v.emp == null ? 'payment' : 'cost';
  await writeLog(db, scope, job.id, kind, input.said || `${job.job_code}: ${parts.join(', ')}${text ? ` (${text})` : ''}`, { source });
  await queueSync(db, scope, 'cost', r.insertId, { source });
  await books.costPosted(db, scope, r.insertId); // Books: Dr cost buckets, Cr Uncategorized Costs
  return { id: r.insertId, job_id: job.id };
}
export const addCost = (scope, input) => tx(async db => insertCost(db, scope, await lockJob(db, scope, input.job_id), input));

// Books PR 5: vendor_id (picked, else found or created from the supplier), due_date (typed, else invoice date + the
// vendor's terms), account_id (picked, else the vendor's default). opts.receiptId is set only by Books receipts;
// opts.paidOnEntry (a receipt confirmed as paid) keeps the bill out of the approval queue.
export async function insertAp(db, scope, job, input, opts = {}) {
  const source = sourceOf(input);
  const vendor = input.vendor_id != null && String(input.vendor_id).trim() !== '' ? await vendors.resolveVendor(db, scope, { vendor_id: input.vendor_id }) : null;
  const supplier = checkList(await listsForSource(db, scope, source), 'ap', 'supplier', str(input.supplier || vendor?.name || '', { max: 120, min: 1, label: 'Supplier' })); // sheet-dropdowns
  const amount = centsOf(input.amount, 'Amount Owed');
  if (amount == null) fail(400, 'Amount Owed is required');
  const invoiceDate = dateOf(input.invoice_date, 'Invoice Date');
  const p = await payables.billFields(db, scope, { vendor, supplier, invoiceDate, dueDate: dateOf(input.due_date, 'Due Date'), accountId: input.account_id, receiptId: opts.receiptId });
  const approval = await payables.approvalFor(db, scope, { amount, source, paid: !!opts.paidOnEntry }); // Books PR 5: the approval policy
  const r = await db.run('INSERT INTO field_ap (workspace_id, project_id, job_id, invoice_no, supplier, invoice_date, amount_cents, source, vendor_id, due_date, account_id, receipt_id, approval) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, job.id, str(input.invoice_no, { max: 60, label: 'Invoice or Check #' }), supplier, invoiceDate, amount, source, p.vendor_id, p.due_date, p.account_id, p.receipt_id, approval]);
  await writeLog(db, scope, job.id, 'update_job', input.said || `A/P: ${supplier} ${money(amount)}`, { source });
  await queueSync(db, scope, 'ap', r.insertId, { source });
  await books.billEntered(db, scope, r.insertId); // Books: Dr expense, Cr A/P (accrual)
  if (!['import', 'sheet'].includes(source)) await emitEvent(db, scope, 'bill_created', { contactId: job.contact_id ?? null, jobId: job.id }, { bill_kind: 'ap', bill_id: Number(r.insertId), supplier, amount_cents: amount, due_date: p.due_date, approval }); // Books PR 5
  return { id: r.insertId, job_id: job.id };
}
export const addAp = (scope, input) => tx(async db => insertAp(db, scope, await lockJob(db, scope, input.job_id), input));
// Books PR 7a: a recurring bill on a job (src/books/recurring.js) is made inside that occurrence's own transaction.
export const insertApOnJob = async (db, scope, jobId, input) => insertAp(db, scope, await lockJob(db, scope, jobId), input);
// BUG-025 (r11-jobs, migration 121): mark a bill on a job paid (paid_at, paid_cents; default today and the full amount)
// or unpaid again. The Roofing Books A/P tab has no paid column, so the sheet sync is not queued and never sees these.
export async function markApPaid(scope, input) {
  const source = sourceOf(input);
  const unpaid = input.unpaid !== undefined && boolOf(input.unpaid, 'Unpaid');
  return tx(async db => {
    const row = await db.get('SELECT * FROM field_ap WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.id ?? input.ap_id, 'Payable'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Payable not found');
    const job = await lockJob(db, scope, row.job_id);
    if (unpaid) {
      if (row.paid_at == null && row.paid_cents == null) return { id: row.id, job_id: job.id, paid: false, changed: false };
      await db.run('UPDATE field_ap SET paid_at=NULL, paid_cents=NULL, paid_method=NULL, paid_bank_account_id=NULL WHERE id=?', [row.id]);
      await books.billPaid(db, scope, row.id); // Books: posts or reverses the bill payment
      await writeLog(db, scope, job.id, 'update_job', `A/P: ${row.supplier} ${money(row.amount_cents)} marked unpaid`, { source });
      return { id: row.id, job_id: job.id, paid: false, changed: true };
    }
    payables.requirePayable(row, 'That bill'); // Books PR 5: approval none or approved
    const paidAt = dateOf(input.paid_at, 'Paid date') ?? today();
    const paid = centsOf(input.paid ?? input.amount, 'Amount paid') ?? (row.amount_cents == null ? null : Number(row.amount_cents));
    if (paid == null) fail(400, 'Amount paid is required (this bill has no amount owed)');
    if (paid < 0) fail(400, 'Amount paid cannot be negative');
    const bank = await payables.paidBankOf(db, scope, input.paid_bank_account_id);
    const method = payables.methodOf(input.paid_method);
    await db.run('UPDATE field_ap SET paid_at=?, paid_cents=?, paid_method=?, paid_bank_account_id=? WHERE id=?', [paidAt, paid, method, bank, row.id]);
    await books.billPaid(db, scope, row.id); // Books: posts or reverses the bill payment
    await writeLog(db, scope, job.id, 'update_job', `A/P: ${row.supplier} paid ${money(paid)} on ${paidAt}${row.amount_cents != null && paid !== Number(row.amount_cents) ? ` (owed ${money(row.amount_cents)})` : ''}`, { source });
    return { id: row.id, job_id: job.id, paid: true, paid_at: paidAt, paid_cents: paid, changed: true };
  });
}
// Mark a job A/R line paid (paid_cents; default the full invoice amount) or unpaid again (paid_cents 0).
// field_ar has no paid_at. The date is written in the Job Log. Books still dates the payment on the invoice date
// (hooks.arPosted); this does not add a paid date to that entry. The Roofing Books A/R tab is pull-only, so the
// outbox row is queued and the drain skips it.
export async function markArPaid(scope, input) {
  const source = sourceOf(input);
  const unpaid = input.unpaid !== undefined && boolOf(input.unpaid, 'Unpaid');
  return tx(async db => {
    const row = await db.get('SELECT * FROM field_ar WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.id ?? input.ar_id, 'Receivable'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Receivable not found');
    const job = await lockJob(db, scope, row.job_id);
    const label = row.invoice_no || `#${row.id}`;
    if (unpaid) {
      if (Number(row.paid_cents) === 0) return { id: row.id, job_id: job.id, paid: false, changed: false };
      await db.run('UPDATE field_ar SET paid_cents=0 WHERE id=?', [row.id]);
      await books.arPosted(db, scope, row.id);
      await writeLog(db, scope, job.id, 'update_job', `A/R: ${label} marked unpaid (was paid ${money(row.paid_cents)})`, { source });
      await queueSync(db, scope, 'ar', row.id, { source });
      await followArOnBoard(db, scope, job, { source });
      await spineAppend(db, scope, 'invoice.unpaid', Number(job.id), { job_id: Number(job.id), ar_id: Number(row.id), invoice_no: label, paid_cents: 0 });
      return { id: row.id, job_id: job.id, paid: false, paid_cents: 0, changed: true };
    }
    const paidOn = dateOf(input.paid_at, 'Paid date') ?? today();
    const paid = centsOf(input.paid ?? input.amount, 'Amount paid') ?? (row.amount_cents == null ? null : Number(row.amount_cents));
    if (paid == null) fail(400, 'Amount paid is required (this receivable has no invoice amount)');
    if (paid < 0) fail(400, 'Amount paid cannot be negative');
    await db.run('UPDATE field_ar SET paid_cents=? WHERE id=?', [paid, row.id]);
    await books.arPosted(db, scope, row.id);
    await writeLog(db, scope, job.id, 'update_job', `A/R: ${label} paid ${money(paid)} on ${paidOn}${row.amount_cents != null && paid !== Number(row.amount_cents) ? ` (invoiced ${money(row.amount_cents)})` : ''}. Books dates this payment on the invoice date.`, { source });
    await queueSync(db, scope, 'ar', row.id, { source });
    await followArOnBoard(db, scope, job, { source });
    if (paid > 0) await spineAppend(db, scope, 'invoice.paid', Number(job.id), { job_id: Number(job.id), ar_id: Number(row.id), invoice_no: label, paid_cents: paid, amount_cents: row.amount_cents == null ? null : Number(row.amount_cents) });
    return { id: row.id, job_id: job.id, paid: paid > 0, paid_on: paidOn, paid_cents: paid, changed: true };
  });
}

// Company expenses: A/P bills tied to no job (field_company_expenses). They never touch a job, so no job total,
// board value or per-job cost can include them. Amount may be blank when the sheet row had none.
// Books PR 5: vendor, due date, account, kind (bill | credit), the paying bank and method. Paid on or before its invoice
// date posts one [both] entry; paid later posts the bill entry plus expense_payment (hooks.companyExpense).
export async function insertCompanyExpense(db, scope, input, opts = {}) {
  const source = sourceOf(input);
  const vendor = input.vendor_id != null && String(input.vendor_id).trim() !== '' ? await vendors.resolveVendor(db, scope, { vendor_id: input.vendor_id }) : null;
  const supplier = checkList(await listsForSource(db, scope, source), 'ap', 'supplier', str(input.supplier || vendor?.name || '', { max: 120, min: 1, label: 'Supplier' })); // sheet-dropdowns (same A/P tab)
  const amount = centsOf(input.amount, 'Amount Owed');
  const kind = payables.kindOf(input.kind);
  if (kind === 'credit' && amount == null) fail(400, 'A vendor credit needs its amount');
  const invoiceDate = dateOf(input.invoice_date, 'Invoice Date');
  // 172: paid on entry (paid_at, optional paid amount) posts [both] Dr expense, Cr bank; otherwise the bill sits in A/P.
  const paidAt = dateOf(input.paid_at, 'Paid date');
  const paidCents = paidAt ? (centsOf(input.paid, 'Amount paid') ?? amount) : null;
  const bank = paidAt ? await payables.paidBankOf(db, scope, input.paid_bank_account_id) : null;
  const method = paidAt ? payables.methodOf(input.paid_method) : null;
  const p = await payables.billFields(db, scope, { vendor, supplier, invoiceDate, dueDate: dateOf(input.due_date, 'Due Date'), accountId: input.account_id, receiptId: opts.receiptId });
  const approval = await payables.approvalFor(db, scope, { amount, kind, source, paid: !!paidAt }); // Books PR 5: the approval policy
  const r = await db.run(`INSERT INTO field_company_expenses (workspace_id, project_id, invoice_no, supplier, payee, invoice_date, amount_cents, source, paid_at, paid_cents,
      vendor_id, due_date, account_id, receipt_id, kind, paid_method, paid_bank_account_id, approval) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [scope.workspaceId, scope.projectId, str(input.invoice_no, { max: 60, label: 'Invoice or Check #' }), supplier, str(input.payee, { max: 120, label: 'Payee' }),
      invoiceDate, amount, source, paidAt, paidCents, p.vendor_id, p.due_date, p.account_id, p.receipt_id, kind, method, bank, approval]);
  await books.companyExpense(db, scope, r.insertId); // Books: bill entry, [both] when paid on entry, or + expense_payment
  if (!['import', 'sheet'].includes(source)) await emitEvent(db, scope, 'bill_created', { contactId: null, jobId: null }, { bill_kind: 'expense', bill_id: Number(r.insertId), supplier, amount_cents: amount, due_date: p.due_date, approval }); // Books PR 5
  return { id: r.insertId };
}
// Books PR 5: a company expense marked paid later (a vendor credit: refunded), or not paid again. Same defaults as
// markApPaid (today, the full amount); approval must be none or approved. Company expenses are hidden from an
// assigned-only login, so it gets the same 404 as a missing one.
export async function markExpensePaid(scope, input) {
  const unpaid = input.unpaid !== undefined && boolOf(input.unpaid, 'Unpaid');
  if (await visibleJobIds(scope)) fail(404, 'Company expense not found');
  return tx(async db => {
    const row = await db.get('SELECT * FROM field_company_expenses WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.id ?? input.expense_id, 'Expense'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Company expense not found');
    const word = row.kind === 'credit' ? 'refunded' : 'paid';
    if (unpaid) {
      if (row.paid_at == null && row.paid_cents == null) return { id: Number(row.id), paid: false, changed: false };
      await db.run('UPDATE field_company_expenses SET paid_at=NULL, paid_cents=NULL, paid_method=NULL, paid_bank_account_id=NULL WHERE id=?', [row.id]);
      await books.companyExpense(db, scope, row.id);
      await activity(db, scope, 'field.expense.unpaid', row.id, `${row.supplier} ${money(row.amount_cents ?? 0)} marked not ${word}`);
      return { id: Number(row.id), paid: false, changed: true };
    }
    if (row.paid_at != null) fail(409, `That expense is already ${word}`);
    payables.requirePayable(row, 'That expense');
    const paidAt = dateOf(input.paid_at, 'Paid date') ?? today();
    const paid = centsOf(input.paid ?? input.amount, 'Amount paid') ?? (row.amount_cents == null ? null : Number(row.amount_cents));
    if (paid == null) fail(400, 'Amount paid is required (this expense has no amount)');
    const bank = await payables.paidBankOf(db, scope, input.paid_bank_account_id);
    const method = payables.methodOf(input.paid_method);
    await db.run('UPDATE field_company_expenses SET paid_at=?, paid_cents=?, paid_method=?, paid_bank_account_id=? WHERE id=?', [paidAt, paid, method, bank, row.id]);
    await books.companyExpense(db, scope, row.id);
    await activity(db, scope, `field.expense.${word}`, row.id, `${row.supplier} ${money(paid)} ${word} on ${paidAt}`);
    return { id: Number(row.id), paid: true, paid_at: paidAt, paid_cents: paid, changed: true };
  });
}
// Books entry edit (2026-10-08): a company expense can be deleted on Company Expenses; its Books entry is reversed in
// the same transaction (hooks.expenseRemoved). There is no sheet row to void: the A/P import only ever inserts these.
export async function removeCompanyExpense(scope, input) {
  return tx(async db => {
    const row = await db.get('SELECT * FROM field_company_expenses WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.id, 'Expense'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Company expense not found');
    await db.run('DELETE FROM field_company_expenses WHERE id=?', [row.id]);
    await books.expenseRemoved(db, scope, row.id);
    return { id: Number(row.id) };
  });
}
export async function listCompanyExpenses(scope, input = {}) {
  let where = 'workspace_id=? AND project_id=?';
  const args = [scope.workspaceId, scope.projectId];
  if (input.search) { where += ' AND (supplier LIKE ? OR payee LIKE ? OR invoice_no LIKE ?)'; const s = `%${String(input.search).slice(0, 160)}%`; args.push(s, s, s); }
  const [rows, tot] = await Promise.all([
    q(`SELECT * FROM field_company_expenses WHERE ${where} ORDER BY invoice_date IS NULL, invoice_date DESC, id DESC LIMIT 1000`, args),
    one(`SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN kind='credit' THEN -amount_cents ELSE amount_cents END), 0) AS total FROM field_company_expenses WHERE ${where}`, args),
  ]);
  return { rows, count: Number(tot.n), total_cents: Number(tot.total) };
}

// Job Profit report: one row per job with every money table summed in SQL (GROUP BY job_id, never a join that
// multiplies lines). This is job money (price, costs, received), not the Books ledger, so the book's Cash/Accrual
// setting does not change it. Books reports read that setting; this page does not.
// Price is the picked bid option, else the job's Repair Price, else the A/R total when one was
// billed (the A/R import carries the signed contract price for jobs whose Repair Price was never filled);
// price_source says which. Received is payments on A/R; costs are the Job Costing tab's materials + sub labor +
// employee labor; A/P is bills on the job. Company expenses (field_company_expenses) are in no row here. Archived
// jobs are out unless input.archived is set. Jobs in Needs Bid, Bid Submitted or Canceled are quotes or dead, not
// receivables: they stay in the table with their own row math, but totals.gross_profit_cents, margin_pct and
// outstanding_cents count sold jobs only, and their price is reported apart as quoted_cents / canceled_cents.
// Job Profit filters: a period on one of the job's dates, plus type / rep / crew / lead source / company, a profit band
// and a price range. The KPI tiles add up the filtered rows, so they follow the same filters.
export const PROFIT_PERIODS = [['', 'All time'], ['this_week', 'This week'], ['last_week', 'Last week'], ['this_month', 'This month'], ['last_month', 'Last month'],
  ['this_quarter', 'This quarter'], ['last_quarter', 'Last quarter'], ['ytd', 'Year to date'], ['last_year', 'Last year'], ['last_30', 'Last 30 days'], ['last_90', 'Last 90 days'], ['custom', 'Custom dates']];
export const PROFIT_DATE_FIELDS = [['date_received', 'Date Received'], ['date_sales', 'Sales Date'], ['date_contract', 'Contract Date'], ['date_build_start', 'Build Start Date'], ['date_completed', 'Date Completed']];
export const PROFIT_BANDS = [['', 'Any profit'], ['losing', 'Losing money'], ['profitable', 'Profitable'], ['needs_price', 'Needs a price']];
// The from/to days (YYYY-MM-DD, inclusive) of a period, counted from `on` (today in the app's zone). Weeks start Monday.
export function periodRange(period, on, custom = {}) {
  const [y, m, d] = String(on).split('-').map(Number);
  const iso = (dt) => dt.toISOString().slice(0, 10);
  const day = (yy, mm, dd) => new Date(Date.UTC(yy, mm, dd));
  const today = day(y, m - 1, d);
  const minus = (n) => day(y, m - 1, d - n);
  const q0 = Math.floor((m - 1) / 3) * 3;
  const dow = (today.getUTCDay() + 6) % 7; // Monday = 0
  switch (period) {
    case 'this_week': return { from: iso(minus(dow)), to: iso(minus(dow - 6)) };
    case 'last_week': return { from: iso(minus(dow + 7)), to: iso(minus(dow + 1)) };
    case 'this_month': return { from: iso(day(y, m - 1, 1)), to: iso(day(y, m, 0)) };
    case 'last_month': return { from: iso(day(y, m - 2, 1)), to: iso(day(y, m - 1, 0)) };
    case 'this_quarter': return { from: iso(day(y, q0, 1)), to: iso(day(y, q0 + 3, 0)) };
    case 'last_quarter': return { from: iso(day(y, q0 - 3, 1)), to: iso(day(y, q0, 0)) };
    case 'ytd': return { from: iso(day(y, 0, 1)), to: iso(today) };
    case 'last_year': return { from: iso(day(y - 1, 0, 1)), to: iso(day(y - 1, 11, 31)) };
    case 'last_30': return { from: iso(minus(29)), to: iso(today) };
    case 'last_90': return { from: iso(minus(89)), to: iso(today) };
    case 'custom': return (custom.from || custom.to) ? { from: custom.from || null, to: custom.to || null } : null;
    default: return null;
  }
}
export const PROFIT_SORTS = ['margin', 'gross_profit', 'price', 'total_cost', 'costs', 'ap', 'received', 'outstanding', 'job_code', 'customer', 'status', 'labor_minutes', 'labor_cost', 'margin_after_labor', 'gross_profit_after_labor', 'contract'];
export const QUOTE_STATUSES = ['Needs Bid', 'Bid Submitted'];
export const DEAD_STATUSES = ['Canceled'];
const isSold = status => !QUOTE_STATUSES.includes(status) && !DEAD_STATUSES.includes(status);
export async function jobProfit(scope, input = {}) {
  let where = 'j.workspace_id=? AND j.project_id=? AND j.deleted_at IS NULL'; // jobs-org (095): trashed jobs are out
  const inner = [scope.workspaceId, scope.projectId];
  const args = [...inner, ...inner, ...inner, ...inner, ...inner, ...inner, scope.workspaceId, scope.projectId, ...inner]; // r11-jobs: the signed-CO join sits before WHERE
  if (!input.archived) where += ' AND j.archived_at IS NULL';
  if (input.status) { where += ' AND j.status=?'; args.push(pick(input.status, STATUSES, 'Status')); }
  if (input.search) { where += ' AND (j.job_code LIKE ? OR c.name LIKE ?)'; const s = `%${String(input.search).slice(0, 160)}%`; args.push(s, s); }
  const range = periodRange(String(input.period || ''), today(), { from: dateOf(input.from, 'From'), to: dateOf(input.to, 'To') });
  if (range) {
    const col = PROFIT_DATE_FIELDS.some(([k]) => k === input.date_field) ? input.date_field : 'date_received';
    if (range.from) { where += ` AND j.${col} >= ?`; args.push(range.from); }
    if (range.to) { where += ` AND j.${col} <= ?`; args.push(range.to); }
  }
  if (input.type) { where += ' AND j.type=?'; args.push(str(input.type, { max: 40, label: 'Type' })); }
  for (const k of ['sales_rep', 'crew', 'lead_source', 'company']) if (input[k]) { where += ` AND j.${k} LIKE ?`; args.push(`%${String(input[k]).slice(0, 120)}%`); }
  const per = (table, cols) => `(SELECT job_id, ${cols} FROM ${table} WHERE workspace_id=? AND project_id=? GROUP BY job_id)`;
  const onlyJobs = await jobFilterSql(scope, 'j.id'); // r11: assigned-only roles see profit on their jobs only
  const raw = await q(`SELECT j.id, j.job_code, j.status, j.archived_at, c.name AS customer_name,
      b.picked_cents, j.price_cents AS job_price_cents, COALESCE(k.costs_cents, 0) AS costs_cents, COALESCE(p.ap_cents, 0) AS ap_cents,
      COALESCE(r.paid_cents, 0) + COALESCE(inv.paid_cents, 0) AS received_cents, COALESCE(r.billed_cents, 0) + COALESCE(inv.billed_cents, 0) AS billed_cents,
      COALESCE(tm.labor_minutes, 0) AS labor_minutes, COALESCE(tm.labor_cost_cents, 0) AS labor_cost_cents, COALESCE(cos.co_cents, 0) AS co_cents
    FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
    LEFT JOIN ${per('field_bids', 'MAX(CASE WHEN picked=1 THEN amount_cents END) AS picked_cents')} b ON b.job_id=j.id
    LEFT JOIN ${per('field_costs', 'SUM(COALESCE(materials_cents, 0) + COALESCE(sub_labor_cents, 0) + COALESCE(employee_labor_cents, 0)) AS costs_cents')} k ON k.job_id=j.id
    LEFT JOIN ${per('field_ap', 'SUM(amount_cents) AS ap_cents')} p ON p.job_id=j.id
    LEFT JOIN ${per('field_ar', 'SUM(paid_cents) AS paid_cents, SUM(amount_cents) AS billed_cents')} r ON r.job_id=j.id
    LEFT JOIN (SELECT field_job_id AS job_id, SUM(paid_cents) AS paid_cents, SUM(total_cents) AS billed_cents FROM crm_documents
      WHERE workspace_id=? AND project_id=? AND kind='invoice' AND status NOT IN ('draft','void') AND field_job_id IS NOT NULL GROUP BY field_job_id) inv ON inv.job_id=j.id
    LEFT JOIN (SELECT e.job_id, SUM(e.minutes) AS labor_minutes, SUM(ROUND(e.minutes * w.hourly_rate_cents / 60)) AS labor_cost_cents
      FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id WHERE e.workspace_id=? AND e.project_id=? AND e.minutes IS NOT NULL GROUP BY e.job_id) tm ON tm.job_id=j.id
    LEFT JOIN (SELECT fp.job_id, SUM(co.delta_cents) AS co_cents FROM field_change_orders co JOIN field_proposals fp ON fp.id=co.proposal_id AND fp.workspace_id=co.workspace_id
      WHERE co.workspace_id=? AND fp.project_id=? AND co.status='signed' GROUP BY fp.job_id) cos ON cos.job_id=j.id
    WHERE ${where}${onlyJobs.sql} LIMIT 2000`, [...args, ...onlyJobs.args]);
  const all = raw.map(r => {
    const m = jobMoney(r); // the same calculation as the Job page KPIs (BUG-010)
    return {
      id: r.id, job_code: r.job_code, customer_name: r.customer_name || '', status: r.status, archived: !!r.archived_at, sold: m.sold,
      price_cents: m.price_cents, price_source: m.price_source, needs_price: m.needs_price, received_cents: m.received_cents, billed_cents: m.billed_cents,
      costs_cents: m.costs_cents, ap_cents: m.ap_cents, total_cost_cents: m.total_cost_cents, gross_profit_cents: m.gross_profit_cents,
      margin_pct: m.margin_pct, outstanding_cents: m.outstanding_cents,
      // Tracked labor (time entries x worker rate) sits beside the Job Costing labor; BUG-017: gross profit after it too.
      labor_minutes: Number(r.labor_minutes), labor_cost_cents: Number(r.labor_cost_cents),
      gross_profit_after_labor_cents: m.gross_profit_after_labor_cents, margin_after_labor_pct: m.margin_after_labor_pct, negative_margin: m.negative_margin,
      co_cents: m.co_cents, contract_cents: m.contract_cents, // BUG-019
    };
  });
  // Profit band and price range are on derived money, so they filter here, before the totals.
  const minC = centsOf(input.min_price, 'Min price'); const maxC = centsOf(input.max_price, 'Max price');
  const rows = all.filter(r => (input.profit === 'losing' ? r.negative_margin : input.profit === 'profitable' ? (!r.needs_price && Number(r.gross_profit_cents) > 0) : input.profit === 'needs_price' ? r.needs_price : true)
    && (minC == null || (r.price_cents != null && Number(r.price_cents) >= minC)) && (maxC == null || (r.price_cents != null && Number(r.price_cents) <= maxC)));
  // Sorting is on derived columns, so it runs here, not in SQL. Rows without a value (no price) sort last either way.
  const sort = PROFIT_SORTS.includes(input.sort) ? input.sort : 'margin';
  const desc = input.dir === 'desc';
  const key = { margin_after_labor: 'margin_after_labor_pct', gross_profit_after_labor: 'gross_profit_after_labor_cents', contract: 'contract_cents', margin: 'margin_pct', gross_profit: 'gross_profit_cents', price: 'price_cents', total_cost: 'total_cost_cents', costs: 'costs_cents', ap: 'ap_cents', received: 'received_cents', outstanding: 'outstanding_cents', job_code: 'job_code', customer: 'customer_name', status: 'status', labor_minutes: 'labor_minutes', labor_cost: 'labor_cost_cents' }[sort];
  rows.sort((a, b) => {
    const x = a[key]; const y = b[key];
    if (x == null || y == null) return (x == null) - (y == null);
    const c = typeof x === 'string' ? x.localeCompare(y, 'en') : x - y;
    return (desc ? -c : c) || a.id - b.id;
  });
  const priced = rows.filter(r => !r.needs_price);
  const soldPriced = priced.filter(r => r.sold);
  const sum = (list, k) => list.reduce((a, r) => a + Number(r[k] || 0), 0);
  const price = sum(priced, 'price_cents'); const soldPrice = sum(soldPriced, 'price_cents'); const gross = sum(soldPriced, 'gross_profit_cents');
  const totals = {
    jobs: rows.length, needs_price: rows.length - priced.length, price_cents: price, received_cents: sum(rows, 'received_cents'), billed_cents: sum(rows, 'billed_cents'),
    costs_cents: sum(rows, 'costs_cents'), ap_cents: sum(rows, 'ap_cents'), total_cost_cents: sum(rows, 'total_cost_cents'),
    // Gross profit, blended margin and outstanding count sold jobs that have a price (not quotes, not canceled);
    // the cost sitting on unpriced jobs is its own number, and so is the price sitting on quotes and canceled jobs.
    gross_profit_cents: gross, margin_pct: soldPrice ? Math.round((gross / soldPrice) * 1000) / 10 : null,
    outstanding_cents: soldPrice - sum(soldPriced, 'received_cents'), unpriced_cost_cents: sum(rows.filter(r => r.needs_price), 'total_cost_cents'),
    sold_price_cents: soldPrice, quoted_cents: sum(priced.filter(r => QUOTE_STATUSES.includes(r.status)), 'price_cents'), canceled_cents: sum(priced.filter(r => DEAD_STATUSES.includes(r.status)), 'price_cents'),
    labor_minutes: sum(rows, 'labor_minutes'), labor_cost_cents: sum(rows, 'labor_cost_cents'),
    // BUG-017 / BUG-019 (r11-jobs): sold priced jobs after tracked labor, losing jobs, and contract value after COs.
    gross_profit_after_labor_cents: sum(soldPriced, 'gross_profit_after_labor_cents'),
    margin_after_labor_pct: soldPrice ? Math.round((sum(soldPriced, 'gross_profit_after_labor_cents') / soldPrice) * 1000) / 10 : null,
    negative_jobs: rows.filter(r => r.negative_margin).length, co_cents: sum(rows, 'co_cents'), contract_cents: sum(rows, 'contract_cents'),
  };
  return { rows, totals, sort, dir: desc ? 'desc' : 'asc', range };
}

// field_ar has no source column (migration 079): the sheet importer marks its rows with an invoice_no that starts
// with "Books A/R" and the Job Log line carries the source. input.said replaces the default log line (importer only).
export async function insertAr(db, scope, job, input) {
  const source = sourceOf(input);
  const amount = centsOf(input.amount, 'Invoice amount');
  if (amount == null) fail(400, 'Invoice amount is required');
  const paid = centsOf(input.paid, 'Paid') ?? 0;
  const r = await db.run('INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, invoice_date, due_date, amount_cents, paid_cents) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, job.id, str(input.invoice_no, { max: 60, label: 'Invoice #' }), dateOf(input.invoice_date, 'Invoice Date'), dateOf(input.due_date, 'Due Date'), amount, paid]);
  await writeLog(db, scope, job.id, 'update_job', input.said || `A/R: invoiced ${money(amount)}, paid ${money(paid)}`, { source });
  await queueSync(db, scope, 'ar', r.insertId, { source });
  await books.arPosted(db, scope, r.insertId); // Books: Dr A/R, Cr income; paid posts like a payment
  // G-09: the invoice step of the lifecycle lands on the same spine stream as the job.
  await spineAppend(db, scope, 'invoice.created', Number(job.id), { job_id: Number(job.id), ar_id: Number(r.insertId), invoice_no: str(input.invoice_no, { max: 60, label: 'Invoice #' }), amount_cents: amount, paid_cents: paid });
  return { id: r.insertId, job_id: job.id };
}
export const addAr = (scope, input) => tx(async db => insertAr(db, scope, await lockJob(db, scope, input.job_id), input));
export async function addNote(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const said = str(input.said, { max: 5000, min: 1, label: 'Note' });
    await writeLog(db, scope, job.id, 'note', said, { next_action: input.next_action, source });
    await notifyMentions(db, scope, said, { title: `Mentioned in the Job Log of ${job.job_code}`, url: `/field/job?project=${scope.projectId}&job=${job.id}&tab=log`, permission: 'jobs.view' }); // jn107; #83 round 5: only people who can open the job
    return { job_id: job.id };
  });
}
const LINES = { bid: 'field_bids', cost: 'field_costs', ap: 'field_ap', ar: 'field_ar' };
const LINE_NAMES = { bid: 'bid option', cost: 'cost', ap: 'A/P', ar: 'A/R' };
// What a removed line held, in sheet words, so the Job Log keeps the money that left the job.
function lineWords(line, r) {
  const amt = (l, c) => (c == null ? null : `${l} ${money(c)}`);
  const join = (parts, note) => `${parts.filter(Boolean).join(', ') || '(no amounts)'}${note ? ` (${note})` : ''}`;
  if (line === 'bid') return join([`"${r.label}" ${money(r.amount_cents)}`], r.description);
  if (line === 'cost') return join([amt('Actual Revenue', r.revenue_cents), amt('Actual Materials', r.materials_cents), amt('Sub Labor', r.sub_labor_cents), amt('Employee Labor', r.employee_labor_cents)], r.materials_text);
  if (line === 'ap') return join([`${r.supplier} ${money(r.amount_cents)}`, r.invoice_no ? `Invoice or Check # ${r.invoice_no}` : null, r.invoice_date ? `Invoice Date ${fmtDate(r.invoice_date)}` : null]);
  return join([amt('invoiced', r.amount_cents), amt('paid', r.paid_cents), r.invoice_no ? `Invoice # ${r.invoice_no}` : null]);
}
export async function removeLine(scope, input) {
  const table = LINES[input.line];
  if (!table) fail(400, 'Unknown line');
  const source = sourceOf(input);
  return tx(async db => {
    const row = await db.get(`SELECT * FROM ${table} WHERE id=? AND workspace_id=? AND project_id=?`, [idOf(input.id, 'Line'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Line not found');
    if (input.line === 'cost' && row.billed_document_id) fail(409, 'This cost is on a draft or issued invoice. Remove its invoice line or void that invoice before removing the cost.');
    const job = await lockJob(db, scope, row.job_id);
    await db.run(`DELETE FROM ${table} WHERE id=?`, [row.id]);
    if (input.line !== 'bid') await books.fieldLineRemoved(db, scope, input.line, row.id); // Books: reverses the line's entries
    await writeLog(db, scope, row.job_id, 'update_job', `Removed ${LINE_NAMES[input.line]} line #${row.id}: ${lineWords(input.line, row)}`, { source });
    // 114: the sheet row is kept and marked VOID (never deleted); bid options have no sheet tab.
    if (input.line !== 'bid') await queueSync(db, scope, input.line, row.id, { op: 'void', source, payload: { job_id: Number(row.job_id), job_code: job.job_code } });
    return { job_id: row.job_id };
  });
}

// ---- Edit a money line on its job (Books Alerts, 2026-10-08) ----
// A/R, Job Costing and A/P lines could only be added or removed; a typo (an A/R line dated 2002 instead of 2026) had no
// fix short of removing it. editLine changes the fields the form sent (a key not sent keeps its value), under the job's
// revision (the same 409 as a job edit; the edit bumps it) and, when the form carries it, the line's own fingerprint
// (line_rev: a sheet pull may have changed the line since the page was opened). It writes the Job Log line with each
// change, queues the line for the Roofing Books outbox (payload.edit lists the sheet fields that changed, so the drain
// writes those cells into the line's linked row; A/R stays pull-only in the sheet) and restates the line in Books
// (hooks.fieldLineEdited: an entry already posted is reversed and re-posted on the new date / amount; a line with no
// entry posts when the edit put it inside the back-fill window).
export const EDIT_FIELDS = {
  ar: { invoice_no: ['invoice_no', 'text', 'Invoice #', 60], invoice_date: ['invoice_date', 'date', 'Invoice Date'], due_date: ['due_date', 'date', 'Due Date'], amount: ['amount_cents', 'signed', 'Amount'], paid: ['paid_cents', 'money', 'Paid'] },
  cost: { cost_date: ['cost_date', 'date', 'Date'], revenue: ['revenue_cents', 'money', 'Actual Revenue'], materials: ['materials_cents', 'money', 'Actual Materials'], sub_labor: ['sub_labor_cents', 'money', 'Sub Labor'], employee_labor: ['employee_labor_cents', 'money', 'Employee Labor'], materials_text: ['materials_text', 'text', 'Material List', 5000] },
  ap: { invoice_no: ['invoice_no', 'text', 'Invoice or Check #', 60], supplier: ['supplier', 'text', 'Supplier', 120], invoice_date: ['invoice_date', 'date', 'Invoice Date'], amount: ['amount_cents', 'money', 'Amount Owed'], paid_at: ['paid_at', 'date', 'Paid date'], paid: ['paid_cents', 'money', 'Amount paid'] },
};
// The Roofing Books column each edited column lands in (sheet-sync LINE_FIELDS keys); A/R is not pushed.
const SHEET_FIELD = { cost: { cost_date: 'cost_date', revenue_cents: 'revenue', materials_cents: 'materials', sub_labor_cents: 'sub_labor', employee_labor_cents: 'employee_labor', materials_text: 'materials_text' }, ap: { invoice_no: 'invoice_no', supplier: 'supplier', invoice_date: 'invoice_date', amount_cents: 'amount' } };
const signedCents = (v, label) => { const s = String(v ?? '').trim(); if (s.startsWith('-')) { const c = centsOf(s.slice(1), label); return c == null ? null : -c; } return centsOf(s, label); };
const editValue = (kind, v) => (v == null || v === '' ? '' : kind === 'date' ? fmtDate(v) : kind === 'text' ? String(v) : String(Number(v)));
const editShow = (kind, v) => (v === '' ? '(blank)' : kind === 'money' || kind === 'signed' ? money(v) : v);
// A short fingerprint of a line's editable values: the edit form carries it, and a line changed since is a 409.
export function lineRev(line, row) {
  const spec = EDIT_FIELDS[line];
  if (!spec || !row) return '';
  const s = Object.values(spec).map(([col, kind]) => editValue(kind, row[col])).join('|');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
export async function editLine(scope, input) {
  const line = input.line;
  const table = { ar: 'field_ar', cost: 'field_costs', ap: 'field_ap' }[line];
  if (!table) fail(400, 'Only A/R, Job Costing and A/P lines can be edited');
  const source = sourceOf(input);
  return tx(async db => {
    const row = await db.get(`SELECT * FROM ${table} WHERE id=? AND workspace_id=? AND project_id=?`, [idOf(input.id, 'Line'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Line not found');
    if (input.job_id != null && input.job_id !== '' && Number(input.job_id) !== Number(row.job_id)) fail(404, 'Line not found on this job');
    const job = await lockJob(db, scope, row.job_id);
    if (input.revision == null || input.revision === '' || Number(job.revision) !== Number(input.revision)) fail(409, 'This job changed. Refresh before saving.');
    const locked = await db.get(`SELECT * FROM ${table} WHERE id=? FOR UPDATE`, [row.id]);
    if (line === 'cost' && locked.billed_document_id) fail(409, 'This cost is on a draft or issued invoice. Remove its invoice line or void that invoice before editing the cost.');
    if (input.line_rev && String(input.line_rev) !== lineRev(line, locked)) fail(409, 'This line changed since the page was opened (a sheet sync or another edit). Refresh before saving.');
    const lists = line === 'ap' ? await listsForSource(db, scope, source) : null;
    const sets = []; const args = []; const changes = []; const sheetFields = [];
    const next = { ...locked };
    for (const [key, [col, kind, label, max]] of Object.entries(EDIT_FIELDS[line])) {
      if (input[key] === undefined) continue;
      let v;
      if (kind === 'date') v = dateOf(input[key], label);
      else if (kind === 'money') v = centsOf(input[key], label);
      else if (kind === 'signed') v = signedCents(input[key], label);
      else if (line === 'ap' && key === 'supplier') v = checkList(lists, 'ap', 'supplier', str(input[key], { max, min: 1, label })); // sheet-dropdowns
      else v = str(input[key], { max, label });
      if (key === 'amount' && v == null) fail(400, `${label} is required`);
      if (line === 'ar' && key === 'paid' && v == null) v = 0;
      const before = editValue(kind, locked[col]); const after = editValue(kind, v);
      if (before === after) continue;
      sets.push(`${col}=?`); args.push(v); next[col] = v;
      changes.push(`${label} ${editShow(kind, before)} → ${editShow(kind, after)}`);
      if (SHEET_FIELD[line]?.[col]) sheetFields.push(SHEET_FIELD[line][col]);
    }
    if (line === 'cost' && ['revenue_cents', 'materials_cents', 'sub_labor_cents', 'employee_labor_cents'].every(c => next[c] == null)) fail(400, 'Enter at least one amount');
    let reapprove = false;
    if (line === 'ap') {
      // Books PR 5 review fix: an unpaid bill raised past the approval minimum waits for approval (an approved one raised
      // goes back to waiting and its decisions are cleared), so a $100 bill edited to $50,000 is not paid unapproved.
      const raised = next.amount_cents != null && BigInt(String(next.amount_cents)) > BigInt(String(locked.amount_cents ?? 0));
      if (raised && ['none', 'approved'].includes(locked.approval) && (await payables.approvalFor(db, scope, { amount: next.amount_cents, kind: locked.kind || 'bill', source: 'app' })) === 'pending') {
        reapprove = locked.approval === 'approved';
        sets.push('approval=?'); args.push('pending'); next.approval = 'pending';
        changes.push('Approval → waiting (amount raised)');
      }
      if (next.paid_at != null && locked.paid_at == null) payables.requirePayable(next, 'That bill'); // Books PR 5
      if (next.paid_at == null && next.paid_cents != null && Number(next.paid_cents) !== 0) fail(400, 'Give the paid date, or clear the amount paid');
      if (next.paid_at == null && next.paid_cents != null) { sets.push('paid_cents=?'); args.push(null); next.paid_cents = null; }
      if (next.paid_at != null && next.paid_cents == null) { sets.push('paid_cents=?'); args.push(next.amount_cents); next.paid_cents = next.amount_cents; }
    }
    if (!sets.length) return { id: Number(row.id), job_id: Number(job.id), line, changed: false };
    await db.run(`UPDATE ${table} SET ${sets.join(', ')} WHERE id=?`, [...args, row.id]);
    if (reapprove) await db.run("DELETE FROM books_bill_approvals WHERE project_id=? AND bill_kind='ap' AND bill_id=?", [scope.projectId, row.id]);
    let vendorNow = locked.vendor_id;
    if (line === 'ap' && next.supplier !== locked.supplier) { // Books PR 5: the vendor follows the supplier text
      const v = await vendors.resolveVendor(db, scope, { supplier: next.supplier });
      vendorNow = v ? v.id : null;
      await db.run('UPDATE field_ap SET vendor_id=? WHERE id=?', [vendorNow, row.id]);
    }
    if (line === 'ap' && (fmtDate(next.invoice_date) !== fmtDate(locked.invoice_date) || next.supplier !== locked.supplier)) {
      // Books PR 5 review fix: a due date that came from the invoice date + the vendor's terms (or none, for a bill
      // entered undated) follows an edited invoice date or vendor; a due date someone typed (it does not match) stays.
      const terms = async (id) => (id == null ? null : (await db.get('SELECT terms_days FROM books_vendors WHERE id=?', [Number(id)]))?.terms_days ?? null);
      const was = fmtDate(locked.due_date);
      if (was == null || was === vendors.dueDateFor(fmtDate(locked.invoice_date), await terms(locked.vendor_id))) {
        const due = vendors.dueDateFor(fmtDate(next.invoice_date), await terms(vendorNow));
        if (due !== was) await db.run('UPDATE field_ap SET due_date=? WHERE id=?', [due, row.id]);
      }
    }
    await db.run('UPDATE field_jobs SET revision=revision+1, updated_by=? WHERE id=?', [source, job.id]);
    await writeLog(db, scope, job.id, 'update_job', input.said || `Edited ${LINE_NAMES[line]} line #${row.id}: ${changes.join('; ')}`, { source });
    if (sheetFields.length) {
      const was = await db.get('SELECT payload FROM field_sync_outbox WHERE workspace_id=? AND project_id=? AND pending_key=?', [scope.workspaceId, scope.projectId, `${line}:${Number(row.id)}`]).catch(() => null);
      let prev = [];
      try { prev = (was?.payload ? (typeof was.payload === 'string' ? JSON.parse(was.payload) : was.payload) : {}).edit || []; } catch { prev = []; }
      await queueSync(db, scope, line, row.id, { source, payload: { job_id: Number(job.id), job_code: job.job_code, edit: [...new Set([...prev, ...sheetFields])] } });
    } else await queueSync(db, scope, line, row.id, { source });
    await books.fieldLineEdited(db, scope, line, row.id); // Books: restate (or post, once inside the back-fill window)
    await activity(db, scope, 'field.line.edited', job.id, `${job.job_code} ${LINE_NAMES[line]} #${row.id}`);
    return { id: Number(row.id), job_id: Number(job.id), line, changed: true, changes };
  });
}

// Called inside crm.moveOpportunity's transaction when a deal lands in a Won stage. Idempotent per deal.
export async function jobForWonDeal(db, scope, deal) {
  const existing = await db.get('SELECT id FROM field_jobs WHERE project_id=? AND opportunity_id=?', [scope.projectId, deal.id]);
  if (existing) return existing;
  await (await import('../crm/staff-alerts.js')).alertBidWon(db, scope, deal); // 262: dynamic import keeps the module graph acyclic
  let amount = Number(deal.amount_cents) || 0;
  // field-permissions-enforce (2026-10-04): a person without money.edit can still win a deal in the CRM, but the job is
  // created without a price (the deal keeps its amount); workflow runs have no userId and act as the system.
  let withheld = false;
  if (scope.userId && amount > 0) {
    const team = await import('./team.js');
    if (!(await team.can(scope, 'money.edit', db))) { amount = 0; withheld = true; } // read through this transaction, not a second pooled connection
  }
  return createJob(db, scope, {
    contact_id: deal.contact_id, opportunity_id: deal.id, status: 'Sold', description: deal.title, date_sales: today(),
    price_cents: amount > 0 ? amount : null,
    said: `Deal "${deal.title}" won → job created${withheld ? ' (price left blank: the person who won it has no money.edit)' : ''}`,
  });
}

export async function listCustomers(scope, input = {}) {
  let where = 'c.workspace_id=? AND c.project_id=? AND c.archived_at IS NULL';
  const args = [scope.workspaceId, scope.projectId];
  if (input.search) { where += ' AND (c.name LIKE ? OR c.phone LIKE ? OR c.email LIKE ?)'; const s = `%${String(input.search).slice(0, 160)}%`; args.push(s, s, s); }
  // r11: an assigned-only role lists the customers of its jobs only, with those jobs' counts and receivables.
  const onlyAj = await jobFilterSql(scope, 'aj.id'); const onlyJ = await jobFilterSql(scope, 'j.id');
  if (onlyJ.sql) { const v = await jobFilterSql(scope, 'vj.id'); where += ` AND c.id IN (SELECT vj.contact_id FROM field_jobs vj WHERE vj.contact_id IS NOT NULL${v.sql})`; args.push(...v.args); }
  // Receivables are summed in correlated subqueries, never joined into the contacts-jobs GROUP BY (a join would multiply COUNT/MIN/MAX/addresses by AR rows).
  const ar = col => `(SELECT COALESCE(SUM(a.${col}), 0) FROM field_ar a JOIN field_jobs aj ON aj.id=a.job_id
        WHERE aj.contact_id=c.id AND aj.archived_at IS NULL AND aj.deleted_at IS NULL AND aj.workspace_id=c.workspace_id AND aj.project_id=c.project_id
          AND a.workspace_id=c.workspace_id AND a.project_id=c.project_id${onlyAj.sql})`;
  const rows = await q(`SELECT c.id, c.name, c.phone, c.email, c.company, COUNT(j.id) AS jobs, MIN(j.date_received) AS first_job, MAX(j.date_received) AS last_job,
      ${ar('paid_cents')} AS paid_cents, ${ar('amount_cents')} AS billed_cents,
      GROUP_CONCAT(DISTINCT NULLIF(j.address, '') SEPARATOR ' | ') AS addresses
    FROM crm_contacts c LEFT JOIN field_jobs j ON j.contact_id=c.id AND j.archived_at IS NULL AND j.deleted_at IS NULL${onlyJ.sql}
    WHERE ${where} GROUP BY c.id, c.name, c.phone, c.email, c.company ORDER BY ${customerOrder(input)} LIMIT 500`, [...onlyAj.args, ...onlyAj.args, ...onlyJ.args, ...args]);
  return rows.map(r => ({ ...r, paid_cents: Number(r.paid_cents), billed_cents: Number(r.billed_cents) }));
}
// BUG-016 (r11-jobs): ?sort= on Customers. last_job (default, newest first), paid (lifetime payments, highest first),
// name (A to Z); ?dir=asc|desc flips it. Ties fall back to the name.
export const CUSTOMER_SORTS = ['last_job', 'paid', 'name'];
function customerOrder(input = {}) {
  const sort = CUSTOMER_SORTS.includes(input.sort) ? input.sort : 'last_job';
  const flip = input.dir === 'asc' || input.dir === 'desc';
  if (sort === 'name') return `c.name ${input.dir === 'desc' ? 'DESC' : 'ASC'}, c.id`;
  if (sort === 'paid') return `paid_cents ${flip && input.dir === 'asc' ? 'ASC' : 'DESC'}, c.name, c.id`;
  return `MAX(j.date_received) IS NULL, MAX(j.date_received) ${flip && input.dir === 'asc' ? 'ASC' : 'DESC'}, c.name, c.id`;
}
// BUG-016: the Customers KPIs count every matching contact (the list stops at 500 rows), with the same search and the
// same assigned-only filter as listCustomers.
export async function countCustomers(scope, input = {}) {
  let where = 'c.workspace_id=? AND c.project_id=? AND c.archived_at IS NULL';
  const args = [scope.workspaceId, scope.projectId];
  if (input.search) { where += ' AND (c.name LIKE ? OR c.phone LIKE ? OR c.email LIKE ?)'; const s = `%${String(input.search).slice(0, 160)}%`; args.push(s, s, s); }
  const v = await jobFilterSql(scope, 'vj.id');
  if (v.sql) { where += ` AND c.id IN (SELECT vj.contact_id FROM field_jobs vj WHERE vj.contact_id IS NOT NULL${v.sql})`; args.push(...v.args); }
  const w = await jobFilterSql(scope, 'wj.id');
  const r = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(EXISTS(SELECT 1 FROM field_jobs wj WHERE wj.contact_id=c.id AND wj.archived_at IS NULL AND wj.deleted_at IS NULL${w.sql})), 0) AS with_jobs
    FROM crm_contacts c WHERE ${where}`, [...w.args, ...args]);
  return { count: Number(r?.n || 0), with_jobs: Number(r?.with_jobs || 0) };
}

// ---- Checklists (migration 088): CompanyCam-style per-job to-do lists ----
// A template is a reusable list of steps owned by a project. Adding a checklist to a job copies the template's
// items at that moment, so a later template edit never changes a job's list. Items are checked one at a time with
// who and when; every change lands in field_log (kind 'checklist'). required_photo_stage is stored and copied for
// the camera lane; nothing else reads it yet.
export const PHOTO_STAGES = ['before', 'during', 'after', 'damage', 'materials', 'other'];
export const STARTER_TEMPLATES = [
  { name: 'Roof inspection', items: [
    ['Photograph the whole roof from the ground on every side', 'before'],
    ['Check flashing at chimneys, walls and vents', null],
    ['Check pipe boots and vent collars', null],
    ['Inspect valleys and ridge for lifted, cracked or missing shingles', null],
    ['Check gutters and downspouts for granules and debris', null],
    ['Look in the attic for daylight, stains or wet insulation', null],
    ['Measure the roof and note the pitch', null],
    ['Photograph every damaged area up close', 'damage'],
  ] },
  { name: 'Tear-off day', items: [
    ['Confirm the dumpster is placed and tarps cover landscaping and the AC unit', null],
    ['Check the delivered materials against the order', 'materials'],
    ['Walk the property with the customer and photograph the exterior', 'before'],
    ['Set up fall protection and ladders', null],
    ['Tear off to the deck and inspect the decking for rot', null],
    ['Replace damaged decking and photograph it', 'during'],
    ['Install ice-and-water shield and underlayment', null],
    ['Magnet-sweep the yard and driveway for nails', null],
  ] },
  { name: 'Final walkthrough', items: [
    ['Photograph the finished roof from every side', 'after'],
    ['Check ridge vent and ridge caps', null],
    ['Check that all flashing is sealed', null],
    ['Confirm gutters are clear and downspouts reattached', null],
    ['Final nail sweep of the yard, driveway and flower beds', null],
    ['Remove all debris and schedule the dumpster pickup', null],
    ['Walk the job with the customer and answer questions', null],
    ['Leave the warranty paperwork and care guide', null],
  ] },
];
const KIND = 'checklist';

function stageOf(v) {
  if (v == null || String(v).trim() === '') return null;
  const s = String(v).trim().toLowerCase();
  if (!PHOTO_STAGES.includes(s)) fail(400, `Photo needed must be one of: ${PHOTO_STAGES.join(', ')}`);
  return s;
}
// Realty RF7 (migration 221): a template item's days before its job's anchor date (the list date). Blank = undated; a
// negative number is days after it. Whole days, at most a year either way.
export function offsetOf(v, label = 'Days before') {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).trim());
  if (!Number.isInteger(n) || n < -365 || n > 365) fail(400, `${label} must be a whole number of days from -365 to 365`);
  return n;
}
function boolOf(v, label = 'Done') {
  if (v === true || v === 1 || /^(1|true|on|yes)$/i.test(String(v))) return 1;
  if (v === false || v === 0 || v == null || /^(0|false|off|no|)$/i.test(String(v))) return 0;
  fail(400, `${label} must be 1 or 0`);
}
// Items from the template editor (repeated item_text + item_stage fields), an array of strings or
// { text, required_photo_stage } objects, or one item per line. Blank lines are dropped.
function itemsOf(input) {
  let texts; let stages = []; let offsets = []; // realty RF7: offsets ride along the rows like the stages
  if (input.item_text !== undefined) { texts = [].concat(input.item_text); stages = [].concat(input.item_stage ?? []); offsets = [].concat(input.item_offset ?? []); }
  else if (Array.isArray(input.items)) {
    texts = input.items.map(i => (i && typeof i === 'object' ? i.text : i));
    stages = input.items.map(i => (i && typeof i === 'object' ? i.required_photo_stage ?? i.stage : null));
    offsets = input.items.map(i => (i && typeof i === 'object' ? i.offset_days : null));
  } else texts = String(input.items ?? '').split(/\r?\n/);
  const out = []; const kept = [];
  const x = extras.parseItemExtras(input, texts.length); // 097: kind + condition per raw row
  texts.forEach((t, i) => { const text = str(t, { max: 255, label: 'Item' }); if (text) { out.push({ text, required_photo_stage: stageOf(stages[i]), kind: x.kinds[i] || 'check', condition: x.conditions[i] || null, offset_days: offsetOf(offsets[i], `Item ${out.length + 1} days before`) }); kept.push(i); } });
  if (out.length > 100) fail(400, 'A checklist holds at most 100 items');
  return extras.resolveConditions(out, kept);
}
export function progressOf(items) {
  items = extras.visibleItems(items); // 097: hidden conditional items do not count
  const total = items.length; const done = items.filter(i => Number(i.done)).length;
  return { done, total, label: `${done}/${total}` };
}
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

async function insertTemplateItems(db, templateId, items) {
  let pos = 0;
  for (const it of items) await db.run('INSERT INTO field_checklist_template_items (template_id, position, text, required_photo_stage, kind, `condition`, offset_days) VALUES (?,?,?,?,?,?,?)', [templateId, ++pos, it.text, it.required_photo_stage, it.kind || 'check', it.condition ? JSON.stringify(it.condition) : null, it.offset_days ?? null]);
}
async function attachTemplateItems(exec, rows) {
  const items = rows.length ? await exec('SELECT * FROM field_checklist_template_items WHERE template_id IN (?) ORDER BY template_id, position, id', [rows.map(r => r.id)]) : [];
  for (const i of items) { i.kind = i.kind || 'check'; i.condition = extras.parseCondition(i.condition); } // 097
  for (const r of rows) { r.items = items.filter(i => Number(i.template_id) === Number(r.id)); r.used = Number(r.used || 0); r.shared = Number(r.shared || 0); r.owned = r.owned == null ? 1 : Number(r.owned); }
  return rows;
}
const TPL_SELECT = 't.*, (SELECT COUNT(*) FROM field_checklists c WHERE c.template_id=t.id) AS used';
// 097: a template is visible to its project and, when shared, to every project of the workspace; owned says which.
const TPL_VISIBLE = '(t.project_id=? OR t.shared=1)';
async function lockTemplate(db, scope, id) {
  const row = await db.get(`SELECT ${TPL_SELECT} FROM field_checklist_templates t WHERE t.id=? AND t.workspace_id=? AND t.project_id=? FOR UPDATE`, [idOf(id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Template not found');
  return row;
}

export async function listTemplates(scope, input = {}) {
  const sc = extras.scopeOf(input.scope); // 097: all (default) | mine | shared
  const vis = sc === 'mine' ? 't.project_id=?' : sc === 'shared' ? `t.shared=1 AND ${TPL_VISIBLE}` : TPL_VISIBLE;
  const rows = await q(`SELECT ${TPL_SELECT}, (t.project_id=?) AS owned FROM field_checklist_templates t WHERE t.workspace_id=? AND ${vis} AND t.archived_at ${input.archived ? 'IS NOT NULL' : 'IS NULL'} ORDER BY t.name, t.id LIMIT 200`,
    [scope.projectId, scope.workspaceId, scope.projectId]);
  return attachTemplateItems(q, rows);
}
export async function readTemplate(scope, id) {
  const row = await one(`SELECT ${TPL_SELECT}, (t.project_id=?) AS owned FROM field_checklist_templates t WHERE t.id=? AND t.workspace_id=? AND ${TPL_VISIBLE}`, [scope.projectId, idOf(id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Template not found');
  return (await attachTemplateItems(q, [row]))[0];
}
export async function createTemplate(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Template name' });
  const items = itemsOf(input);
  if (!items.length) fail(400, 'Add at least one item');
  const shared = input.shared === undefined ? 0 : boolOf(input.shared, 'Shared'); // 097
  const source = extras.sourceOfTemplate(input.source === 'starter' ? 'manual' : input.source); // 'starter' is the seeder's alone
  return tx(async db => {
    const r = await db.run('INSERT INTO field_checklist_templates (workspace_id, project_id, name, shared, source) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, shared, source]);
    await insertTemplateItems(db, r.insertId, items);
    await activity(db, scope, 'field.checklist_template.created', r.insertId, name);
    await writeLog(db, scope, null, KIND, `Template "${name}" created (${plural(items.length, 'item')}${source === 'ai' ? ', drafted with AI' : ''}${shared ? ', shared' : ''})`, {});
    return { id: r.insertId, name, items: items.length, shared, source };
  });
}
// Rename and replace the items wholesale (the editor posts the whole list). Checklists already on jobs keep their copies.
export async function updateTemplate(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Template name' });
  const items = itemsOf(input);
  if (!items.length) fail(400, 'Add at least one item');
  return tx(async db => {
    const tpl = await lockTemplate(db, scope, input.template_id);
    if (tpl.archived_at) fail(409, 'This template is archived. Restore it first.');
    await db.run('UPDATE field_checklist_templates SET name=? WHERE id=?', [name, tpl.id]);
    await db.run('DELETE FROM field_checklist_template_items WHERE template_id=?', [tpl.id]);
    await insertTemplateItems(db, tpl.id, items);
    await activity(db, scope, 'field.checklist_template.updated', tpl.id, name);
    return { id: tpl.id, name, items: items.length };
  });
}
export async function archiveTemplate(scope, input) {
  return tx(async db => {
    const tpl = await lockTemplate(db, scope, input.template_id);
    await db.run(`UPDATE field_checklist_templates SET archived_at=${input.restore ? 'NULL' : 'NOW()'} WHERE id=?`, [tpl.id]);
    await activity(db, scope, input.restore ? 'field.checklist_template.restored' : 'field.checklist_template.archived', tpl.id, tpl.name);
    return { id: tpl.id, archived: !input.restore };
  });
}
// The three roofing starters (or another starter list: src/pm/seeds.js passes the property starters). A starter whose name
// already exists (live or archived) is skipped, so the button is safe to press twice.
export async function seedStarterTemplates(scope, list = STARTER_TEMPLATES, transaction = null) {
  const seed = async db => {
    const have = new Set((await db.all('SELECT name FROM field_checklist_templates WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map(r => r.name.toLowerCase()));
    const created = [];
    for (const s of list) {
      if (have.has(s.name.toLowerCase())) continue;
      const r = await db.run("INSERT INTO field_checklist_templates (workspace_id, project_id, name, source) VALUES (?,?,?,'starter')", [scope.workspaceId, scope.projectId, s.name]);
      await insertTemplateItems(db, r.insertId, s.items.map(([text, required_photo_stage, offset_days = null]) => ({ text, required_photo_stage, offset_days })));
      created.push(s.name);
    }
    if (created.length) await activity(db, scope, 'field.checklist_template.seeded', null, created.join(', '));
    return { created, skipped: list.length - created.length };
  };
  return transaction ? seed(transaction) : tx(seed);
}

async function attachItems(exec, lists) {
  const items = lists.length
    ? await exec('SELECT i.*, u.name AS done_by_name FROM field_checklist_items i LEFT JOIN users u ON u.id=i.done_by WHERE i.checklist_id IN (?) ORDER BY i.checklist_id, i.position, i.id', [lists.map(l => l.id)])
    : [];
  for (const i of items) i.done_at_et = i.done_at ? businessTime(i.done_at) : null;
  for (const l of lists) { l.items = extras.applyConditions(items.filter(i => Number(i.checklist_id) === Number(l.id))); l.progress = progressOf(l.items); }
  return lists;
}
export async function checklistsForJob(scope, jobId) {
  await requireJobAccess(scope, idOf(jobId, 'Job')); // r11: assigned-only roles
  const lists = await q('SELECT * FROM field_checklists WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY id', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  return attachItems(q, lists);
}
// job_id -> { done, total, label } for the board cards; jobs without a checklist are absent.
export async function checklistProgressByJob(scope) {
  let only;
  // 097: conditions decide which items count, so the sum runs here, per checklist, not in SQL.
  const rows = await q(`SELECT c.job_id, c.id AS checklist_id, i.position, i.done, i.value, i.\`condition\` FROM field_checklists c JOIN field_checklist_items i ON i.checklist_id=c.id
    WHERE c.workspace_id=? AND c.project_id=?${(only = await jobFilterSql(scope, 'c.job_id')).sql} ORDER BY c.id, i.position`, [scope.workspaceId, scope.projectId, ...only.args]); // r11-jobs
  const byList = new Map();
  for (const r of rows) { if (!byList.has(r.checklist_id)) byList.set(r.checklist_id, { job_id: r.job_id, items: [] }); byList.get(r.checklist_id).items.push(r); }
  const out = {};
  for (const l of byList.values()) {
    const p = progressOf(extras.applyConditions(l.items));
    const cur = out[l.job_id] || { done: 0, total: 0 };
    out[l.job_id] = { done: cur.done + p.done, total: cur.total + p.total, label: `${cur.done + p.done}/${cur.total + p.total}` };
  }
  return out;
}
// Every checklist on a live job in the project, newest first, for the Checklists page and the read-only API.
export async function listJobChecklists(scope) {
  let only;
  const lists = await q(`SELECT c.*, j.job_code, j.status AS job_status FROM field_checklists c JOIN field_jobs j ON j.id=c.job_id
    WHERE c.workspace_id=? AND c.project_id=? AND j.archived_at IS NULL AND j.deleted_at IS NULL${(only = await jobFilterSql(scope, 'j.id')).sql} ORDER BY c.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, ...only.args]); // BUG-002
  return attachItems(q, lists);
}

async function lockChecklist(db, scope, id) {
  const row = await db.get('SELECT * FROM field_checklists WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Checklist'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Checklist not found');
  await lockJob(db, scope, row.job_id);
  return row;
}
async function lockItem(db, scope, id) {
  const row = await db.get(`SELECT i.*, c.job_id, c.name AS checklist_name FROM field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id
    WHERE i.id=? AND c.workspace_id=? AND c.project_id=? FOR UPDATE`, [idOf(id, 'Item'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Item not found');
  await lockJob(db, scope, row.job_id);
  return row;
}

// From a template (items copied, name defaults to the template's) or blank (name required, items optional).
export async function addChecklistToJob(scope, input, transaction = null) {
  const source = sourceOf(input);
  const add = async db => {
    const job = await lockJob(db, scope, input.job_id);
    let name = str(input.name, { max: 120, label: 'Checklist name' }); let items; let templateId = null;
    if (input.template_id) {
      const tpl = await extras.usableTemplate(db, scope, input.template_id); // 097: own or shared in the workspace
      if (tpl.archived_at) fail(409, 'That template is archived.');
      templateId = tpl.id; name = name || tpl.name;
      items = await db.all('SELECT text, required_photo_stage, kind, `condition`, offset_days FROM field_checklist_template_items WHERE template_id=? ORDER BY position, id', [tpl.id]);
    } else {
      if (!name) fail(400, 'Checklist name is required');
      items = itemsOf(input);
    }
    const r = await db.run('INSERT INTO field_checklists (workspace_id, project_id, job_id, name, template_id) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, name, templateId]);
    let pos = 0;
    // realty RF7: a templated item keeps its own copy of the offset; a blank checklist's items are undated.
    for (const it of items) await db.run('INSERT INTO field_checklist_items (checklist_id, position, text, required_photo_stage, kind, `condition`, offset_days) VALUES (?,?,?,?,?,?,?)', [r.insertId, ++pos, it.text, it.required_photo_stage, it.kind || 'check', it.condition ? JSON.stringify(extras.parseCondition(it.condition)) : null, templateId ? (it.offset_days ?? null) : null]);
    if (templateId && job.anchor_on) await datePunchList(db, scope, job.id); // realty RF7: the job has a list date, so date the copy now
    await writeLog(db, scope, job.id, KIND, `Checklist "${name}" added (${plural(items.length, 'item')}${templateId ? ', from template' : ''})`, { source });
    return { id: r.insertId, job_id: job.id, name, items: items.length };
  };
  return transaction ? add(transaction) : tx(add);
}
// Realty RF7 (migrations 221, 236): every item copied from a template item that carries offset_days keeps that offset on
// itself (field_checklist_items.offset_days) and is due that many days before its job's anchor_on (the list date). The
// copy, not the live template, dates it, so editing the template (a row deleted or moved, an offset changed) never
// re-dates or un-dates a punch list already on a job; a step added on the job has no offset and no date. Run inside the
// caller's transaction whenever anchor_on changes or a templated checklist lands on a job with an anchor; with no anchor
// every such date is cleared.
export async function datePunchList(db, scope, jobId) {
  await db.run(`UPDATE field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id JOIN field_jobs j ON j.id=c.job_id AND j.workspace_id=c.workspace_id AND j.project_id=c.project_id
    SET i.due_on = CASE WHEN j.anchor_on IS NULL OR i.offset_days IS NULL THEN NULL ELSE DATE_SUB(j.anchor_on, INTERVAL i.offset_days DAY) END
    WHERE c.job_id=? AND c.workspace_id=? AND c.project_id=?`, [jobId, scope.workspaceId, scope.projectId]);
}
// expected_done (when sent) guards two phones checking the same box: a mismatch is a 409, like a board move.
// BUG-023 (r11-jobs): an item with required_photo_stage cannot be checked off (or filled in) until a photo of that
// stage is on the job (live, not in the photo trash). The 400 says which photo is missing.
// Realty field RF4: every inspection of a unit is a checklist on the unit's one standing Inspection job, so on an
// inspection's checklist (pm_inspections.checklist_id) the photo must be filed to an item of that checklist; an earlier
// inspection's photos do not count again.
export async function requireStagePhoto(db, item) {
  if (!item?.required_photo_stage) return;
  const inspection = item.checklist_id ? await db.get('SELECT id FROM pm_inspections WHERE checklist_id=? LIMIT 1', [item.checklist_id]) : null;
  const hit = inspection
    ? await db.get('SELECT f.id FROM field_photos f JOIN field_checklist_items i ON i.id=f.checklist_item_id WHERE f.job_id=? AND f.stage=? AND f.deleted_at IS NULL AND i.checklist_id=? LIMIT 1', [item.job_id, item.required_photo_stage, item.checklist_id])
    : await db.get('SELECT id FROM field_photos WHERE job_id=? AND stage=? AND deleted_at IS NULL LIMIT 1', [item.job_id, item.required_photo_stage]);
  if (!hit) fail(400, inspection
    ? `Add a "${item.required_photo_stage}" photo to this inspection before checking off "${item.text}". This item needs one, and photos from an earlier inspection do not count.`
    : `Add a "${item.required_photo_stage}" photo to this job before checking off "${item.text}". This item needs one.`);
}
export async function setChecklistItemDone(scope, input) {
  const source = sourceOf(input);
  const done = boolOf(input.done);
  return tx(async db => {
    const item = await lockItem(db, scope, input.item_id);
    if (input.expected_done !== undefined && Number(item.done) !== boolOf(input.expected_done, 'Expected')) fail(409, 'This item changed. Refresh before checking it.');
    if (Number(item.done) === done) return { item_id: item.id, job_id: item.job_id, done, changed: false };
    if (done) await requireStagePhoto(db, item); // BUG-023
    if (done) await db.run('UPDATE field_checklist_items SET done=1, done_by=?, done_at=NOW(3) WHERE id=?', [scope.userId ?? null, item.id]);
    else await db.run('UPDATE field_checklist_items SET done=0, done_by=NULL, done_at=NULL WHERE id=?', [item.id]);
    await writeLog(db, scope, item.job_id, KIND, `${done ? 'Done' : 'Undone'}: ${item.checklist_name} > ${item.text}`, { source });
    return { item_id: item.id, job_id: item.job_id, done, changed: true };
  });
}
export async function addChecklistItem(scope, input) {
  const source = sourceOf(input);
  const text = str(input.text, { max: 255, min: 1, label: 'Item' });
  const stage = stageOf(input.required_photo_stage);
  const kind = extras.kindOf(input.kind); // 097
  const cond = extras.conditionOf({ item: input.condition_item, when: input.condition_when, value: input.condition_value });
  return tx(async db => {
    const list = await lockChecklist(db, scope, input.checklist_id);
    const { n, p } = await db.get('SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS p FROM field_checklist_items WHERE checklist_id=?', [list.id]);
    if (Number(n) >= 100) fail(400, 'A checklist holds at most 100 items');
    if (cond && !await db.get('SELECT id FROM field_checklist_items WHERE checklist_id=? AND position=?', [list.id, cond.item_position])) fail(400, `No item #${cond.item_position} on this checklist`);
    const r = await db.run('INSERT INTO field_checklist_items (checklist_id, position, text, required_photo_stage, kind, `condition`) VALUES (?,?,?,?,?,?)', [list.id, Number(p) + 1, text, stage, kind, cond ? JSON.stringify(cond) : null]);
    await writeLog(db, scope, list.job_id, KIND, `Added to ${list.name}: ${text}`, { source });
    return { id: r.insertId, checklist_id: list.id, job_id: list.job_id };
  });
}
export async function noteChecklistItem(scope, input) {
  const source = sourceOf(input);
  const note = str(input.note, { max: 500, label: 'Note' });
  return tx(async db => {
    const item = await lockItem(db, scope, input.item_id);
    if ((item.note || '') === note) return { item_id: item.id, job_id: item.job_id, changed: false };
    await db.run('UPDATE field_checklist_items SET note=? WHERE id=?', [note, item.id]);
    await writeLog(db, scope, item.job_id, KIND, `Note on ${item.checklist_name} > ${item.text}: ${note || '(cleared)'}`, { source });
    return { item_id: item.id, job_id: item.job_id, changed: true };
  });
}
export async function removeChecklistItem(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const item = await lockItem(db, scope, input.item_id);
    await db.run('DELETE FROM field_checklist_items WHERE id=?', [item.id]);
    await writeLog(db, scope, item.job_id, KIND, `Removed from ${item.checklist_name}: ${item.text}${Number(item.done) ? ' (was done)' : ''}`, { source });
    return { checklist_id: item.checklist_id, job_id: item.job_id };
  });
}
// OSS track (SortableJS on the Job page): reorder a checklist's items by drag. `order` lists item ids in their new
// order; `expected` lists the same ids in the order the page showed them (the revision guard: anything else is a 409,
// like a board move). Items not in the list (conditional items hidden on the page) keep their slots, and the moved
// items fill the remaining slots in the new order. Positions are renumbered 1..n and every condition that pointed at
// an old position is rewritten to the same item's new position, so "show only when #3 is done" follows item 3.
const idList = (v, label) => {
  const raw = Array.isArray(v) ? v : String(v ?? '').split(',');
  const ids = raw.map(x => String(x).trim()).filter(Boolean).map(x => idOf(x, label));
  if (new Set(ids).size !== ids.length) fail(400, `${label} order lists an item twice`);
  return ids;
};
export function reorderPlan(items, order) {
  const moved = new Set(order);
  const slots = items.map(it => (moved.has(Number(it.id)) ? null : Number(it.id)));
  let k = 0;
  const finalIds = slots.map(id => (id == null ? order[k++] : id));
  const newPos = new Map(finalIds.map((id, i) => [id, i + 1]));
  const oldToNew = new Map(items.map(it => [Number(it.position), newPos.get(Number(it.id))]));
  return finalIds.map((id, i) => {
    const it = items.find(x => Number(x.id) === id);
    const cond = it.condition == null ? null : (typeof it.condition === 'object' ? it.condition : JSON.parse(it.condition));
    const nextCond = cond && Number.isInteger(Number(cond.item_position)) && oldToNew.has(Number(cond.item_position)) ? { ...cond, item_position: oldToNew.get(Number(cond.item_position)) } : cond;
    return { id, position: i + 1, condition: nextCond, changed: Number(it.position) !== i + 1 || JSON.stringify(cond) !== JSON.stringify(nextCond) };
  });
}
export async function reorderChecklistItems(scope, input) {
  const source = sourceOf(input);
  const order = idList(input.order, 'Item');
  const expected = idList(input.expected, 'Item');
  if (!order.length) fail(400, 'Nothing to reorder');
  return tx(async db => {
    const list = await lockChecklist(db, scope, input.checklist_id);
    const items = await db.all('SELECT id, position, text, `condition` FROM field_checklist_items WHERE checklist_id=? ORDER BY position, id FOR UPDATE', [list.id]);
    const ids = new Set(items.map(i => Number(i.id)));
    if (order.some(id => !ids.has(id))) fail(404, 'Item not found on this checklist');
    const shown = items.filter(i => expected.includes(Number(i.id))).map(i => Number(i.id));
    if (expected.length !== order.length || [...order].sort().join() !== [...expected].sort().join() || shown.join() !== expected.join()) fail(409, 'This checklist changed. Refresh before reordering.');
    const plan = reorderPlan(items, order);
    if (!plan.some(p => p.changed)) return { checklist_id: list.id, job_id: list.job_id, changed: false };
    for (const p of plan) if (p.changed) await db.run('UPDATE field_checklist_items SET position=?, `condition`=? WHERE id=?', [p.position, p.condition ? JSON.stringify(p.condition) : null, p.id]);
    await writeLog(db, scope, list.job_id, KIND, `Reordered ${list.name}`, { source });
    return { checklist_id: list.id, job_id: list.job_id, changed: true, order: plan.map(p => p.id) };
  });
}
export async function removeChecklist(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const list = await lockChecklist(db, scope, input.checklist_id);
    const p = progressOf(await db.all('SELECT done FROM field_checklist_items WHERE checklist_id=?', [list.id]));
    await db.run('DELETE FROM field_checklist_items WHERE checklist_id=?', [list.id]);
    await db.run('DELETE FROM field_checklists WHERE id=?', [list.id]);
    await writeLog(db, scope, list.job_id, KIND, `Removed checklist "${list.name}" (${p.label} done)`, { source });
    return { job_id: list.job_id };
  });
}

// ---- Time tracking (migration 089): workers and time entries, the Jobber "Time tracking" idea ----
// A worker is a named crew member for this project (user_id ties one to a login when wanted) with an hourly cost
// rate in cents when Marcos gives one. A time entry is one stretch of work on one job by one worker: a running timer
// has ended_at NULL and minutes NULL; stopping it, or typing an entry, fills ended_at and minutes = elapsed minus
// break_minutes. A worker has at most one running timer: starting a second one is refused (409), never silently
// stopping the first. Labor cost is minutes x the worker's current rate / 60, rounded to the cent per entry, and only
// when the worker has a rate. Every write lands in field_log (kind 'time'). Times are stored UTC and read in Eastern.
const TIME_KIND = 'time';
export const MAX_ENTRY_MINUTES = 24 * 60;

// Eastern wall clock ('YYYY-MM-DD' + 'HH:MM') -> the UTC instant. Two passes settle the DST offset.
export function fromBusinessTime(date, hhmm) {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const wanted = Date.UTC(y, m - 1, d, h, mi);
  let t = wanted;
  for (let i = 0; i < 2; i++) {
    const p = etParts(new Date(t));
    t += wanted - Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
  }
  return new Date(t);
}
export function clockOf(v, label = 'Time') {
  if (v == null || String(v).trim() === '') return null;
  const m = String(v).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) fail(400, `${label} must be a time like 07:30 (24-hour)`);
  return `${pad(m[1])}:${m[2]}`;
}
export function minutesOf(v, label = 'Minutes', { max = MAX_ENTRY_MINUTES } = {}) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).trim());
  if (!Number.isInteger(n) || n < 0 || n > max) fail(400, `${label} must be a whole number of minutes, 0 to ${max}`);
  return n;
}
// '1.5h' / '3h' / '0h' for chips and totals; a '7:05' style stays out so a label never looks like a clock time.
export function hoursLabel(minutes) {
  const h = Number(minutes || 0) / 60;
  return `${h.toFixed(2).replace(/\.?0+$/, '')}h`;
}
export function laborCostCents(minutes, rateCents) {
  if (minutes == null || rateCents == null) return null;
  return Math.round(Number(minutes) * Number(rateCents) / 60);
}
// Monday of the Eastern week holding `date` ('YYYY-MM-DD', default today), plus the seven days and UTC bounds.
export function weekOf(date) {
  const iso = date ? dateOf(date, 'Week') : today();
  const [y, m, d] = iso.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d);
  const dow = (new Date(t).getUTCDay() + 6) % 7; // Monday = 0
  const dayIso = ms => new Date(ms).toISOString().slice(0, 10);
  const start = t - dow * 86400000;
  const days = Array.from({ length: 7 }, (_, i) => dayIso(start + i * 86400000));
  const nextMonday = dayIso(start + 7 * 86400000);
  return { start: days[0], end: days[6], days, prev: dayIso(start - 7 * 86400000), next: nextMonday, from: fromBusinessTime(days[0], '00:00'), to: fromBusinessTime(nextMonday, '00:00') };
}
function rateOf(input) {
  if (input.rate !== undefined) return centsOf(input.rate, 'Hourly rate');
  if (input.hourly_rate_cents !== undefined && input.hourly_rate_cents !== null && input.hourly_rate_cents !== '') {
    const n = Number(input.hourly_rate_cents);
    if (!Number.isSafeInteger(n) || n < 0) fail(400, 'Hourly rate is invalid');
    return n;
  }
  return null;
}
async function workerUserId(db, scope, v) {
  if (v == null || String(v).trim() === '') return null;
  const u = await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [idOf(v, 'Login'), scope.workspaceId]);
  if (!u) fail(404, 'That login is not in this workspace');
  return u.id;
}
async function lockWorker(db, scope, id, { allowInactive = false } = {}) {
  const row = await db.get('SELECT * FROM field_workers WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Worker'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Worker not found');
  if (!allowInactive && !Number(row.active)) fail(409, `${row.name} is deactivated. Restore the worker first.`);
  return row;
}
function shapeEntry(e, now = new Date()) {
  const running = e.ended_at == null;
  const rate = e.hourly_rate_cents == null ? null : Number(e.hourly_rate_cents);
  const minutes = e.minutes == null ? null : Number(e.minutes);
  const elapsed = running ? Math.max(0, Math.floor((now - new Date(e.started_at)) / 60000) - Number(e.break_minutes || 0)) : null;
  return {
    id: e.id, job_id: e.job_id, job_code: e.job_code, worker_id: e.worker_id, worker_name: e.worker_name, hourly_rate_cents: rate,
    started_at: e.started_at, ended_at: e.ended_at, date: businessDay(new Date(e.started_at)).date,
    start_et: businessTime(e.started_at).slice(11), end_et: running ? null : businessTime(e.ended_at).slice(11),
    minutes, break_minutes: Number(e.break_minutes || 0), running, elapsed_minutes: elapsed,
    cost_cents: laborCostCents(minutes, rate), note: e.note || '', created_by: e.created_by,
    edited_by: e.edited_by ?? null, edited_at: e.edited_at ?? null, edited: e.edited_at != null, // BUG-024
  };
}
const ENTRY_SELECT = 'e.*, w.name AS worker_name, w.hourly_rate_cents, j.job_code';
const ENTRY_FROM = 'FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id JOIN field_jobs j ON j.id=e.job_id';
function timeTotals(entries) {
  const stopped = entries.filter(e => !e.running);
  const minutes = stopped.reduce((a, e) => a + e.minutes, 0);
  return {
    minutes, hours_label: hoursLabel(minutes), running: entries.length - stopped.length,
    cost_cents: stopped.reduce((a, e) => a + (e.cost_cents || 0), 0), unrated_minutes: stopped.filter(e => e.cost_cents == null).reduce((a, e) => a + e.minutes, 0),
  };
}

export async function listWorkers(scope, input = {}) {
  const rows = await q(`SELECT w.*, u.email AS user_email, (SELECT COUNT(*) FROM field_time_entries e WHERE e.worker_id=w.id AND e.ended_at IS NULL) AS running
    FROM field_workers w LEFT JOIN users u ON u.id=w.user_id WHERE w.workspace_id=? AND w.project_id=?${input.all ? '' : ' AND w.active=1'} ORDER BY w.active DESC, w.name, w.id LIMIT 200`,
  [scope.workspaceId, scope.projectId]);
  return rows.map(r => ({ ...r, active: Number(r.active), running: Number(r.running), hourly_rate_cents: r.hourly_rate_cents == null ? null : Number(r.hourly_rate_cents) }));
}
export async function createWorker(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Worker name' });
  const rate = rateOf(input);
  return tx(async db => {
    const userId = await workerUserId(db, scope, input.user_id);
    const r = await db.run('INSERT INTO field_workers (workspace_id, project_id, name, hourly_rate_cents, user_id) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, rate, userId]);
    await activity(db, scope, 'field.worker.created', r.insertId, name);
    return { id: r.insertId, name, hourly_rate_cents: rate, user_id: userId };
  });
}
// Rename, set or clear the rate (rate: '' clears it), tie to a login, deactivate (active=0) or restore (active=1).
// A deactivated worker keeps every entry and stays on old timesheets; only the start-timer list drops them.
export async function updateWorker(scope, input) {
  return tx(async db => {
    const w = await lockWorker(db, scope, input.worker_id, { allowInactive: true });
    const name = input.name === undefined ? w.name : str(input.name, { max: 120, min: 1, label: 'Worker name' });
    const rate = input.rate === undefined && input.hourly_rate_cents === undefined ? (w.hourly_rate_cents == null ? null : Number(w.hourly_rate_cents)) : rateOf(input);
    const userId = input.user_id === undefined ? w.user_id : await workerUserId(db, scope, input.user_id);
    const active = input.active === undefined ? Number(w.active) : boolOf(input.active, 'Active');
    if (!active && Number(w.active) && await db.get('SELECT id FROM field_time_entries WHERE worker_id=? AND ended_at IS NULL', [w.id])) fail(409, `${w.name} has a running timer. Stop it first.`);
    await db.run('UPDATE field_workers SET name=?, hourly_rate_cents=?, user_id=?, active=? WHERE id=?', [name, rate, userId, active, w.id]);
    await activity(db, scope, 'field.worker.updated', w.id, name);
    return { id: w.id, name, hourly_rate_cents: rate, user_id: userId, active };
  });
}
export const deactivateWorker = (scope, input) => updateWorker(scope, { worker_id: input.worker_id, active: 0 });
export const restoreWorker = (scope, input) => updateWorker(scope, { worker_id: input.worker_id, active: 1 });

export async function startTimer(scope, input) {
  const source = sourceOf(input);
  const note = str(input.note, { max: 500, label: 'Note' });
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const w = await lockWorker(db, scope, input.worker_id);
    const open = await db.get('SELECT e.id, j.job_code FROM field_time_entries e JOIN field_jobs j ON j.id=e.job_id WHERE e.worker_id=? AND e.ended_at IS NULL FOR UPDATE', [w.id]);
    if (open) fail(409, `${w.name} already has a timer running on ${open.job_code}. Stop it first.`);
    await assertWeekOpen(db, scope, new Date()); // BUG-024
    const r = await db.run('INSERT INTO field_time_entries (workspace_id, project_id, job_id, worker_id, started_at, note, created_by) VALUES (?,?,?,?,NOW(),?,?)',
      [scope.workspaceId, scope.projectId, job.id, w.id, note, scope.userId ?? null]);
    await writeLog(db, scope, job.id, TIME_KIND, `Timer started: ${w.name}${note ? ` (${note})` : ''}`, { source });
    return { id: r.insertId, job_id: job.id, worker_id: w.id, running: true };
  });
}
// Stops a running timer: minutes = whole minutes elapsed minus break_minutes (never below 0). Stopping twice is a 409.
export async function stopTimer(scope, input) {
  const source = sourceOf(input);
  const brk = minutesOf(input.break_minutes, 'Break') ?? 0;
  return tx(async db => {
    const e = await db.get('SELECT e.*, w.name AS worker_name FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id WHERE e.id=? AND e.workspace_id=? AND e.project_id=? FOR UPDATE', [idOf(input.entry_id, 'Timer'), scope.workspaceId, scope.projectId]);
    if (!e) fail(404, 'Timer not found');
    const job = await lockJob(db, scope, e.job_id, { access: false }); // BUG-002: a running timer can always be stopped (requireTimer gates whose)
    if (e.ended_at != null) fail(409, 'This timer is already stopped.');
    const note = input.note === undefined ? e.note : str(input.note, { max: 500, label: 'Note' });
    const { now } = await db.get('SELECT NOW() AS now');
    const elapsed = Math.floor((new Date(now) - new Date(e.started_at)) / 60000);
    const minutes = Math.max(0, elapsed - brk);
    await db.run('UPDATE field_time_entries SET ended_at=?, minutes=?, break_minutes=?, note=? WHERE id=?', [now, minutes, brk, note, e.id]);
    await writeLog(db, scope, job.id, TIME_KIND, `Timer stopped: ${e.worker_name} ${hoursLabel(minutes)}${brk ? ` (break ${brk} min)` : ''}${note ? ` (${note})` : ''}`, { source });
    return { id: e.id, job_id: job.id, worker_id: e.worker_id, minutes, break_minutes: brk, running: false };
  });
}
// ---- BUG-024 (r11-jobs, migration 121): week approval locks a week; a stopped entry can be edited (missed punch) ----
// The week of an instant (Eastern Monday). A locked week refuses add, edit and remove of the entries that start in it.
const weekStartOf = at => weekOf(businessDay(new Date(at)).date).start;
export async function weekApproval(scope, weekStart, exec = null) {
  const sql = 'SELECT a.*, u.name AS approved_by_name, u.email AS approved_by_email FROM field_time_week_approvals a LEFT JOIN users u ON u.id=a.approved_by WHERE a.workspace_id=? AND a.project_id=? AND a.week_start=?';
  const args = [scope.workspaceId, scope.projectId, weekStart];
  try { return (exec ? await exec.get(sql, args) : await one(sql, args)) || null; } catch (e) { if (e.errno === 1146) return null; throw e; }
}
async function assertWeekOpen(db, scope, at) {
  const ws = weekStartOf(at);
  const a = await weekApproval(scope, ws, db);
  if (a) fail(409, `The week of ${ws} is approved and locked. Reopen it on Timesheets to change its time.`);
}
async function whoName(db, scope) {
  if (!scope.userId) return 'the system';
  const u = await db.get('SELECT name, email FROM users WHERE id=?', [scope.userId]);
  return u?.name || u?.email || `user ${scope.userId}`;
}
// Approve (lock) or reopen a week. Approving refuses while a timer that started in the week is still running.
export async function approveWeek(scope, input) {
  const week = weekOf(input.week);
  const note = str(input.note, { max: 500, label: 'Note' });
  return tx(async db => {
    if (await weekApproval(scope, week.start, db)) return { week: week.start, approved: true, changed: false };
    const running = await db.get('SELECT COUNT(*) AS n FROM field_time_entries WHERE workspace_id=? AND project_id=? AND ended_at IS NULL AND started_at >= ? AND started_at < ?', [scope.workspaceId, scope.projectId, week.from, week.to]);
    if (Number(running.n)) fail(409, `${running.n} timer${Number(running.n) === 1 ? ' is' : 's are'} still running in this week. Stop ${Number(running.n) === 1 ? 'it' : 'them'} before approving.`);
    try { await db.run('INSERT INTO field_time_week_approvals (workspace_id, project_id, week_start, approved_by, note) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, week.start, scope.userId ?? null, note]); }
    catch (e) { if (e.errno !== 1062) throw e; return { week: week.start, approved: true, changed: false }; }
    await activity(db, scope, 'field.time.week_approved', null, week.start);
    return { week: week.start, approved: true, changed: true };
  });
}
export async function reopenWeek(scope, input) {
  const week = weekOf(input.week);
  return tx(async db => {
    const r = await db.run('DELETE FROM field_time_week_approvals WHERE workspace_id=? AND project_id=? AND week_start=?', [scope.workspaceId, scope.projectId, week.start]);
    if (r.affectedRows) await activity(db, scope, 'field.time.week_reopened', null, week.start);
    return { week: week.start, approved: false, changed: !!r.affectedRows };
  });
}
// Parse a typed entry (add and edit share it): date + start + end, or date + minutes (+ optional start).
function typedEntry(input) {
  const note = str(input.note, { max: 500, label: 'Note' });
  const date = dateOf(input.date, 'Date') ?? today();
  const start = clockOf(input.start, 'Start');
  const end = clockOf(input.end, 'End');
  const typed = minutesOf(input.minutes, 'Minutes');
  const brk = minutesOf(input.break_minutes, 'Break') ?? 0;
  let startedAt; let endedAt; let minutes;
  if (end != null) {
    if (start == null) fail(400, 'Start is required with an end time');
    startedAt = fromBusinessTime(date, start); endedAt = fromBusinessTime(date, end);
    if (endedAt <= startedAt) fail(400, 'End must be after start (type minutes for a shift that crosses midnight)');
    minutes = Math.round((endedAt - startedAt) / 60000) - brk;
    if (minutes < 0) fail(400, 'Break is longer than the shift');
    if (typed != null && typed !== minutes) fail(400, `Start to end is ${minutes} minutes after the break; leave Minutes blank or make them agree`);
  } else {
    if (typed == null) fail(400, 'Enter an end time or the minutes worked');
    minutes = typed;
    startedAt = fromBusinessTime(date, start ?? '12:00');
    endedAt = new Date(startedAt.getTime() + (minutes + brk) * 60000);
  }
  return { note, date, start, end, brk, startedAt, endedAt, minutes };
}
const entryWords = e => `${hoursLabel(e.minutes)} on ${businessDay(new Date(e.started_at)).date} ${businessTime(e.started_at).slice(11)}–${businessTime(e.ended_at).slice(11)}${Number(e.break_minutes) ? ` (break ${e.break_minutes} min)` : ''}${e.note ? ` "${e.note}"` : ''}`;
// Edit a stopped entry in place (a missed punch). The Job Log line names who changed it, the old and the new values.
export async function updateTimeEntry(scope, input) {
  const source = sourceOf(input);
  const t = typedEntry(input);
  return tx(async db => {
    const e = await db.get('SELECT e.*, w.name AS worker_name FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id WHERE e.id=? AND e.workspace_id=? AND e.project_id=? FOR UPDATE', [idOf(input.entry_id, 'Time entry'), scope.workspaceId, scope.projectId]);
    if (!e) fail(404, 'Time entry not found');
    if (e.billed_document_id) fail(409, 'This time entry is on a draft or issued invoice. Remove its invoice line or void that invoice before editing it.');
    await lockJob(db, scope, e.job_id);
    if (e.ended_at == null) fail(409, 'This timer is still running. Stop it first, then edit it.');
    await assertWeekOpen(db, scope, e.started_at);
    await assertWeekOpen(db, scope, t.startedAt);
    const before = entryWords(e);
    await db.run('UPDATE field_time_entries SET started_at=?, ended_at=?, minutes=?, break_minutes=?, note=?, edited_by=?, edited_at=NOW(3) WHERE id=?', [t.startedAt, t.endedAt, t.minutes, t.brk, t.note, scope.userId ?? null, e.id]);
    const after = entryWords({ ...e, started_at: t.startedAt, ended_at: t.endedAt, minutes: t.minutes, break_minutes: t.brk, note: t.note });
    if (before !== after) await writeLog(db, scope, e.job_id, TIME_KIND, `Time edited by ${await whoName(db, scope)}: ${e.worker_name} was ${before}; now ${after}`, { source });
    return { id: e.id, job_id: e.job_id, worker_id: e.worker_id, minutes: t.minutes, changed: before !== after };
  });
}

// A typed entry: date + start + end (Eastern, same day, end after start), or date + minutes (optional start; the entry
// then ends at start + minutes + break so stored rows always agree with minutes). Without a start it sits at noon.
export async function addTimeEntry(scope, input) {
  const source = sourceOf(input);
  const note = str(input.note, { max: 500, label: 'Note' });
  const date = dateOf(input.date, 'Date') ?? today();
  const start = clockOf(input.start, 'Start');
  const end = clockOf(input.end, 'End');
  const typed = minutesOf(input.minutes, 'Minutes');
  const brk = minutesOf(input.break_minutes, 'Break') ?? 0;
  let startedAt; let endedAt; let minutes;
  if (end != null) {
    if (start == null) fail(400, 'Start is required with an end time');
    startedAt = fromBusinessTime(date, start); endedAt = fromBusinessTime(date, end);
    if (endedAt <= startedAt) fail(400, 'End must be after start (type minutes for a shift that crosses midnight)');
    minutes = Math.round((endedAt - startedAt) / 60000) - brk;
    if (minutes < 0) fail(400, 'Break is longer than the shift');
    if (typed != null && typed !== minutes) fail(400, `Start to end is ${minutes} minutes after the break; leave Minutes blank or make them agree`);
  } else {
    if (typed == null) fail(400, 'Enter an end time or the minutes worked');
    minutes = typed;
    startedAt = fromBusinessTime(date, start ?? '12:00');
    endedAt = new Date(startedAt.getTime() + (minutes + brk) * 60000);
  }
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const w = await lockWorker(db, scope, input.worker_id);
    await assertWeekOpen(db, scope, startedAt); // BUG-024
    const r = await db.run('INSERT INTO field_time_entries (workspace_id, project_id, job_id, worker_id, started_at, ended_at, minutes, break_minutes, note, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, w.id, startedAt, endedAt, minutes, brk, note, scope.userId ?? null]);
    await writeLog(db, scope, job.id, TIME_KIND, `Time added: ${w.name} ${hoursLabel(minutes)} on ${date}${start ? ` from ${start}` : ''}${end ? ` to ${end}` : ''}${brk ? ` (break ${brk} min)` : ''}${note ? ` (${note})` : ''}`, { source });
    return { id: r.insertId, job_id: job.id, worker_id: w.id, date, minutes, break_minutes: brk };
  });
}
export async function removeTimeEntry(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const e = await db.get('SELECT e.*, w.name AS worker_name FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id WHERE e.id=? AND e.workspace_id=? AND e.project_id=? FOR UPDATE', [idOf(input.entry_id, 'Time entry'), scope.workspaceId, scope.projectId]);
    if (!e) fail(404, 'Time entry not found');
    if (e.billed_document_id) fail(409, 'This time entry is on a draft or issued invoice. Remove its invoice line or void that invoice before removing it.');
    await lockJob(db, scope, e.job_id);
    await assertWeekOpen(db, scope, e.started_at); // BUG-024
    await db.run('DELETE FROM field_time_entries WHERE id=?', [e.id]);
    const what = e.ended_at == null ? 'running timer' : `${hoursLabel(e.minutes)} on ${businessDay(new Date(e.started_at)).date}`;
    await writeLog(db, scope, e.job_id, TIME_KIND, `Time removed: ${e.worker_name} ${what}${e.note ? ` (${e.note})` : ''}`, { source });
    return { job_id: e.job_id, worker_id: e.worker_id };
  });
}

// Every entry on one job (running first, then newest) with the totals: tracked minutes, labor cost where a rate exists.
export async function timeForJob(scope, jobId) {
  await requireJobAccess(scope, idOf(jobId, 'Job')); // r11: assigned-only roles
  const rows = await q(`SELECT ${ENTRY_SELECT} ${ENTRY_FROM} WHERE e.job_id=? AND e.workspace_id=? AND e.project_id=? ORDER BY e.ended_at IS NULL DESC, e.started_at DESC, e.id DESC LIMIT 500`, [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  const now = new Date();
  const entries = rows.map(e => shapeEntry(e, now));
  return { entries, totals: timeTotals(entries) };
}
// job_id -> { minutes, label } of stopped entries, for the board chip; jobs with no time are absent.
export async function timeByJob(scope) {
  const only = await jobFilterSql(scope, 'job_id'); // r11-jobs: assigned-only roles get their jobs' chips only
  const rows = await q(`SELECT job_id, SUM(minutes) AS minutes FROM field_time_entries WHERE workspace_id=? AND project_id=? AND minutes IS NOT NULL${only.sql} GROUP BY job_id`, [scope.workspaceId, scope.projectId, ...only.args]);
  return Object.fromEntries(rows.filter(r => Number(r.minutes) > 0).map(r => [r.job_id, { minutes: Number(r.minutes), label: hoursLabel(r.minutes) }]));
}
// Week view (Monday to Sunday, Eastern): one row per worker with minutes per day, filtered by worker and/or job.
// Running timers inside the week are listed but never counted; a day bucket is the Eastern date the entry started.
export async function timesheetWeek(scope, input = {}) {
  const week = weekOf(input.week);
  let where = 'e.workspace_id=? AND e.project_id=? AND e.started_at >= ? AND e.started_at < ?';
  const args = [scope.workspaceId, scope.projectId, week.from, week.to];
  if (input.worker_id) { where += ' AND e.worker_id=?'; args.push(idOf(input.worker_id, 'Worker')); }
  if (input.job_id) { where += ' AND e.job_id=?'; args.push(idOf(input.job_id, 'Job')); }
  const only = await jobFilterSql(scope, 'e.job_id'); // BUG-002: assigned-only roles see time on their jobs only
  const rows = await q(`SELECT ${ENTRY_SELECT} ${ENTRY_FROM} WHERE ${where}${only.sql} ORDER BY e.started_at, e.id LIMIT 5000`, [...args, ...only.args]);
  const now = new Date();
  const entries = rows.map(e => shapeEntry(e, now));
  const byWorker = new Map();
  for (const e of entries) {
    if (!byWorker.has(e.worker_id)) byWorker.set(e.worker_id, { worker_id: e.worker_id, worker_name: e.worker_name, hourly_rate_cents: e.hourly_rate_cents, days: Object.fromEntries(week.days.map(d => [d, 0])), minutes: 0, cost_cents: 0, running: 0, jobs: new Set() });
    const w = byWorker.get(e.worker_id);
    w.jobs.add(e.job_code);
    if (e.running) { w.running++; continue; }
    w.days[e.date] = (w.days[e.date] || 0) + e.minutes;
    w.minutes += e.minutes;
    w.cost_cents += e.cost_cents || 0;
  }
  const workers = [...byWorker.values()].sort((a, b) => a.worker_name.localeCompare(b.worker_name, 'en') || a.worker_id - b.worker_id)
    .map(w => ({ ...w, jobs: [...w.jobs].sort(), hours_label: hoursLabel(w.minutes), cost_cents: w.hourly_rate_cents == null ? null : w.cost_cents }));
  const by_day = Object.fromEntries(week.days.map(d => [d, workers.reduce((a, w) => a + (w.days[d] || 0), 0)]));
  const totals = { ...timeTotals(entries), by_day, workers: workers.length, jobs: new Set(entries.map(e => e.job_code)).size };
  return { week: { start: week.start, end: week.end, days: week.days, prev: week.prev, next: week.next }, workers, entries, totals };
}
// CSV rows for a week: worker name and job code only, never a customer name, phone or address.
export const TIMESHEET_CSV_COLUMNS = [
  { key: 'worker_name', label: 'Worker' }, { key: 'job_code', label: 'Job ID' }, { key: 'date', label: 'Date' }, { key: 'start_et', label: 'Start (ET)' },
  { key: 'end_et', label: 'End (ET)' }, { key: 'minutes', label: 'Minutes' }, { key: 'break_minutes', label: 'Break min' }, { key: 'note', label: 'Note' },
];
export function timesheetCsvRows(entries) {
  return entries.map(e => Object.fromEntries(TIMESHEET_CSV_COLUMNS.map(c => [c.key, c.key === 'end_et' && e.running ? 'running' : c.key === 'minutes' && e.running ? '' : e[c.key]])));
}

// ---- 097 glue (checklists + time extras): helpers the extra modules share; the logic lives in
// src/field/checklists-extra.js and src/field/time-report.js ----
export { lockJob, lockItem, lockChecklist, lockTemplate, sourceOf, boolOf, stageOf, itemsOf, etParts, today };

// Signatures (migration 093) live in their own module; re-exported so every field module imports from one place.
export { signDocument, listSignatures, readSignaturePng, readSignatureStrokes, parseSignaturePng, parseStrokes, PNG_MAGIC, MAX_PNG_BYTES } from './signatures.js';
