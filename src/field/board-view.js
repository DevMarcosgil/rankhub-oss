// src/field/board-view.js — lane E (Roofr walk 2026-10-30, rows RX-w1-08..29): the pure rules behind the Jobs board and
// the Jobs list: stage categories and the "never hide the last stage of a category" rule, the sort menu, the filter
// drawer (stage multi-select, updated and close-date presets, lead source incl. Unassigned, creation source, owner),
// the list's 18 selectable columns, the card's report / proposal / updated chips, the row quick actions and the delete
// guard. No database, no network: every function takes plain job rows and a `today` / `now` so tests are exact.
// Labels and layout are our own.
import { translator as makeTranslator } from '../i18n.js';

// ---------- how a job was created (RX-w1-15) ----------
export const CREATION_SOURCES = Object.freeze({
  user: 'Added by a person', import: 'Imported', instant_estimator: 'Instant estimate form', measurement: 'Measurement report',
  website: 'Website form', voice: 'Voice receptionist', zapier: 'Zapier', api: 'API / MCP',
});
// Roofr's names for the same sources (external-api, roofr-site, voice-lead, measurement-report) are read as ours.
const CREATION_SOURCE_ALIASES = Object.freeze({ external_api: 'api', roofr_site: 'website', voice_lead: 'voice', measurement_report: 'measurement' });
export const creationSourceOf = (v, fallback = 'user') => {
  const raw = String(v ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const s = Object.hasOwn(CREATION_SOURCE_ALIASES, raw) ? CREATION_SOURCE_ALIASES[raw] : raw;
  return Object.hasOwn(CREATION_SOURCES, s) ? s : fallback;
};
// A create through REST API v1 or MCP (req.api) is 'api' unless it names a known source; a browser form keeps what it sent.
export const creationSourceForCall = (req, v) => (req?.api ? creationSourceOf(v, 'api') : v);
export const creationSourceLabel = v => CREATION_SOURCES[creationSourceOf(v)] || CREATION_SOURCES.user;

// ---------- stage categories (RX-w1-08) ----------
export const STAGE_CATEGORIES = Object.freeze(['incoming', 'qualified', 'won', 'completed', 'lost', 'unqualified']);
export const STAGE_CATEGORY_LABELS = Object.freeze({ incoming: 'New and incoming', qualified: 'Qualified and quoting', won: 'Sold and in production', completed: 'Finished', lost: 'Lost', unqualified: 'Not a fit' });
const FINISHED_STEPS = new Set(['done', 'invoiced', 'paid']);
// status = { kind: open|won|done|lost, journey_step, label }
export function stageCategory(st = {}) {
  const kind = String(st.kind || 'open');
  if (kind === 'lost') return /unqualified|not a fit|no response|out of area/i.test(String(st.label || st.key || '')) ? 'unqualified' : 'lost';
  if (kind === 'done') return 'completed';
  if (kind === 'won') return FINISHED_STEPS.has(String(st.journey_step || '')) ? 'completed' : 'won';
  return String(st.journey_step || 'new_lead') === 'new_lead' ? 'incoming' : 'qualified';
}
// How many visible stages each category has.
export function categoryCounts(statuses = []) {
  const out = Object.fromEntries(STAGE_CATEGORIES.map(c => [c, 0]));
  for (const st of statuses) if (!Number(st.hidden)) out[stageCategory(st)] += 1;
  return out;
}
// Hiding `target` is allowed unless it is the last visible stage of a category that is in use (has any stage at all).
export function canHideStage(statuses = [], target) {
  const t = statuses.find(s => String(s.id) === String(target?.id ?? target));
  if (!t || Number(t.hidden)) return { ok: true };
  const cat = stageCategory(t);
  const visible = statuses.filter(s => !Number(s.hidden) && stageCategory(s) === cat);
  if (visible.length <= 1) return { ok: false, category: cat, reason: `Keep at least one visible stage in "${STAGE_CATEGORY_LABELS[cat]}". Add or show another stage there first.` };
  return { ok: true };
}

// ---------- dates ----------
export const isoDay = v => {
  if (v == null || v === '') return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
  const s = String(v); return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '';
};
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
// A DB text stamp with no zone is read as UTC, so the result never depends on the server's clock zone.
const ms = v => { if (v instanceof Date) return v.getTime(); let s = String(v ?? '').trim().replace(' ', 'T'); if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s += 'Z'; const t = Date.parse(s); return Number.isFinite(t) ? t : 0; };

export const UPDATED_PRESETS = Object.freeze({ today: 'Today', yesterday: 'Yesterday', last_7: 'Last 7 days', last_30: 'Last 30 days', this_month: 'This month', last_month: 'Last month', ytd: 'Year to date' });
export const CLOSE_PRESETS = Object.freeze({ overdue: 'Past due', today: 'Today', next_7: 'Next 7 days', next_30: 'Next 30 days', this_month: 'This month', next_month: 'Next month', none: 'No close date' });
// -> { from, to } inclusive ISO days ('' = open ended).
export function presetRange(key, today) {
  const y = Number(today.slice(0, 4)); const m = Number(today.slice(5, 7));
  const first = (yy, mm) => `${yy}-${String(mm).padStart(2, '0')}-01`;
  const lastOf = (yy, mm) => addDays(first(mm === 12 ? yy + 1 : yy, mm === 12 ? 1 : mm + 1), -1);
  switch (key) {
    case 'today': return { from: today, to: today };
    case 'yesterday': return { from: addDays(today, -1), to: addDays(today, -1) };
    case 'last_7': return { from: addDays(today, -6), to: today };
    case 'last_30': return { from: addDays(today, -29), to: today };
    case 'this_month': return { from: first(y, m), to: lastOf(y, m) };
    case 'last_month': return m === 1 ? { from: first(y - 1, 12), to: lastOf(y - 1, 12) } : { from: first(y, m - 1), to: lastOf(y, m - 1) };
    case 'next_month': return m === 12 ? { from: first(y + 1, 1), to: lastOf(y + 1, 1) } : { from: first(y, m + 1), to: lastOf(y, m + 1) };
    case 'ytd': return { from: `${y}-01-01`, to: today };
    case 'overdue': return { from: '', to: addDays(today, -1) };
    case 'next_7': return { from: today, to: addDays(today, 6) };
    case 'next_30': return { from: today, to: addDays(today, 29) };
    default: return null;
  }
}

// ---------- sort (RX-w1-11, RX-w1-23) ----------
export const SORTS = Object.freeze({
  updated_desc: 'Last updated, newest first', updated_asc: 'Last updated, oldest first',
  created_desc: 'Created, newest first', created_asc: 'Created, oldest first',
  close_asc: 'Close date, soonest first', close_desc: 'Close date, latest first',
  address_asc: 'Address, A to Z', address_desc: 'Address, Z to A',
  name_asc: 'Name, A to Z', name_desc: 'Name, Z to A',
  value_desc: 'Value, highest first', value_asc: 'Value, lowest first',
  stage_time_desc: 'Longest in stage first', stage_time_asc: 'Shortest in stage first',
  job_id_asc: 'Job ID, low to high', job_id_desc: 'Job ID, high to low',
});
export const DEFAULT_SORT = 'updated_desc';
export const sortKeyOf = v => (Object.hasOwn(SORTS, String(v)) ? String(v) : DEFAULT_SORT);
export const jobTitle = j => String(j.job_name || '').trim() || String(j.address || '').trim() || String(j.job_code || '').trim() || `Job ${j.id}`;
const nameOf = j => (jobTitle(j) || '').toLowerCase();
const cmpText = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' });
// Jobs with no value for the sort key always go last, whatever the direction.
function byKey(get, dir, kind) {
  return (a, b) => {
    const x = get(a); const y = get(b);
    const xe = x == null || x === '' || x === 0 && kind === 'time'; const ye = y == null || y === '' || y === 0 && kind === 'time';
    if (xe && ye) return Number(b.id) - Number(a.id);
    if (xe) return 1; if (ye) return -1;
    const c = kind === 'text' ? cmpText(x, y) : x - y;
    return (dir === 'asc' ? c : -c) || Number(b.id) - Number(a.id);
  };
}
export function sortJobs(jobs, sortKey = DEFAULT_SORT, { now = new Date() } = {}) {
  const key = sortKeyOf(sortKey); const [field, dir] = [key.slice(0, key.lastIndexOf('_')), key.slice(key.lastIndexOf('_') + 1)];
  const nowMs = now.getTime();
  const spec = {
    updated: [j => ms(j.updated_at), 'time'], created: [j => ms(j.created_at), 'time'], close: [j => (isoDay(j.close_date) ? ms(`${isoDay(j.close_date)}T12:00:00Z`) : null), 'time'],
    address: [j => String(j.address || '').trim().toLowerCase(), 'text'], name: [nameOf, 'text'],
    value: [j => (j.price_cents == null ? null : Number(j.price_cents)), 'num'],
    stage_time: [j => (j.status_changed_at ? nowMs - ms(j.status_changed_at) : null), 'num'],
    job_id: [j => String(j.job_code || j.id), 'text'],
  }[field];
  return jobs.slice().sort(byKey(spec[0], dir, spec[1]));
}

// ---------- filters (RX-w1-11, RX-w1-15, RX-w1-27, RX-w1-29) ----------
export const FILTER_KEYS = ['stages', 'updated', 'close', 'lead_source', 'source', 'owner'];
const list = v => (Array.isArray(v) ? v : String(v ?? '').split(',')).map(s => String(s).trim()).filter(Boolean);
// Reads query / body values into the clean state the page and the saved preference share.
export function parseViewState(input = {}) {
  const out = { sort: sortKeyOf(input.sort) };
  const stages = list(input.stages ?? input.stage).slice(0, 40); if (stages.length) out.stages = stages;
  if (Object.hasOwn(UPDATED_PRESETS, input.updated)) out.updated = input.updated;
  if (Object.hasOwn(CLOSE_PRESETS, input.close)) out.close = input.close;
  const ls = String(input.lead_source ?? '').trim().slice(0, 80); if (ls) out.lead_source = ls;
  if (Object.hasOwn(CREATION_SOURCES, input.source)) out.source = input.source;
  if (/^\d+$/.test(String(input.owner ?? ''))) out.owner = String(input.owner);
  return out;
}
export const UNASSIGNED = '__none';
export function filterJobs(jobs, state = {}, { today } = {}) {
  const stages = state.stages && state.stages.length ? new Set(state.stages) : null;
  const upd = state.updated ? presetRange(state.updated, today) : null;
  const clo = state.close && state.close !== 'none' ? presetRange(state.close, today) : null;
  return jobs.filter(j => {
    if (stages && !stages.has(String(j.status || ''))) return false;
    if (upd) { const d = isoDay(j.updated_at instanceof Date ? j.updated_at : String(j.updated_at || '').replace(' ', 'T')); if (!d || d < upd.from || d > upd.to) return false; }
    if (state.close === 'none') { if (isoDay(j.close_date)) return false; } else if (clo) { const d = isoDay(j.close_date); if (!d || (clo.from && d < clo.from) || (clo.to && d > clo.to)) return false; }
    if (state.lead_source) { const ls = String(j.lead_source || '').trim(); if (state.lead_source === UNASSIGNED ? ls !== '' : ls.toLowerCase() !== state.lead_source.toLowerCase()) return false; }
    if (state.source && creationSourceOf(j.creation_source) !== state.source) return false;
    if (state.owner && String(j.owner_user_id ?? '') !== state.owner) return false;
    return true;
  });
}
export const activeFilterCount = state => FILTER_KEYS.filter(k => (Array.isArray(state[k]) ? state[k].length : state[k])).length;
export function viewSummary(state = {}) {
  const bits = [];
  if (state.stages?.length) bits.push(`${state.stages.length} stage${state.stages.length === 1 ? '' : 's'}`);
  if (state.updated) bits.push(`Updated: ${UPDATED_PRESETS[state.updated]}`);
  if (state.close) bits.push(`Close: ${CLOSE_PRESETS[state.close]}`);
  if (state.lead_source) bits.push(`Lead source: ${state.lead_source === UNASSIGNED ? 'Unassigned' : state.lead_source}`);
  if (state.source) bits.push(`Created by: ${CREATION_SOURCES[state.source]}`);
  if (state.owner) bits.push('Owner picked');
  return bits.length ? bits.join(' · ') : 'None';
}
// What is saved per user (RX-w1-12): board and list keep separate state; list also keeps its columns.
export function serializeViewState(state = {}, columns = null) {
  const o = { ...parseViewState(state) };
  if (columns) o.columns = listColumnsOf(columns);
  return JSON.stringify(o);
}
export function deserializeViewState(text) {
  let raw = null; try { raw = typeof text === 'string' ? JSON.parse(text) : text; } catch { raw = null; }
  if (!raw || typeof raw !== 'object') return { sort: DEFAULT_SORT };
  const out = parseViewState(raw); if (Array.isArray(raw.columns)) out.columns = listColumnsOf(raw.columns); return out;
}

// ---------- time words ----------
// i18n-es-residual: an optional translator (tr) localizes the relative-time words; the default
// identity translator keeps every existing caller and the API payloads English-stable.
const identityTr = makeTranslator('en');
export function agoText(at, now = new Date(), tr = identityTr) {
  const t = ms(at); if (!t) return '';
  const s = Math.max(0, Math.floor((now.getTime() - t) / 1000));
  if (s < 60) return tr('just now'); if (s < 3600) return tr('{n} min ago', { n: Math.floor(s / 60) });
  if (s < 86400) return tr('{n} h ago', { n: Math.floor(s / 3600) }); if (s < 86400 * 60) return tr('{n} d ago', { n: Math.floor(s / 86400) });
  return tr('{n} mo ago', { n: Math.floor(s / 86400 / 30) });
}
export function timeInStage(changedAt, now = new Date(), tr = identityTr) {
  const t = ms(changedAt); if (!t) return '';
  const d = Math.floor((now.getTime() - t) / 86400000);
  return d <= 0 ? tr('New to stage') : d === 1 ? tr('1 day in stage') : tr('{n} days in stage', { n: d });
}
const initials = name => String(name || '').split(/[\s@.]+/).filter(Boolean).slice(0, 2).map(p => p[0].toUpperCase()).join('');

// ---------- the card (RX-w1-10) ----------
// docs = { reports: n, proposal: 'draft'|'sent'|... | null }; owners = Map(userId -> name)
// Roofr L5 (RX-w6-48): the company can title cards by customer name instead of job name / address.
export const cardTitle = (j, mode = 'job') => (mode === 'customer' && String(j.customer_name || '').trim()) || jobTitle(j);
// Where the title came from, so the card prints it only when it adds a line: 'customer', 'name', 'address' or 'code'.
export function cardTitleFrom(j, mode = 'job') {
  if (mode === 'customer' && String(j.customer_name || '').trim()) return 'customer';
  if (String(j.job_name || '').trim()) return 'name';
  return String(j.address || '').trim() ? 'address' : 'code';
}
export function cardChips(job, { docs = {}, owners = new Map(), now = new Date(), titleMode = 'job', tr = identityTr } = {}) {
  const chips = [];
  if (docs.reports) chips.push({ key: 'report', text: docs.reports > 1 ? `${docs.reports} measurements` : 'Measurement on file' });
  if (docs.proposal) chips.push({ key: 'proposal', text: `Proposal: ${String(docs.proposal).replace(/_/g, ' ')}` });
  const ownerName = job.owner_user_id != null ? owners.get(String(job.owner_user_id)) : '';
  return { title: cardTitle(job, titleMode), title_from: cardTitleFrom(job, titleMode), title_mode: titleMode === 'customer' ? 'customer' : 'job', chips, in_stage: timeInStage(job.status_changed_at, now, tr), updated: agoText(job.updated_at, now, tr), owner: ownerName || '', owner_initials: initials(ownerName) };
}

// ---------- the list grid (RX-w1-22) ----------
const money = c => (c == null ? '' : `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
export const LIST_COLUMNS = Object.freeze([
  { key: 'updated', label: 'Last updated', sort: 'updated', get: (j, c) => agoText(j.updated_at, c.now, c.tr || identityTr) },
  { key: 'in_stage', label: 'Time in stage', sort: 'stage_time', get: (j, c) => timeInStage(j.status_changed_at, c.now, c.tr || identityTr) },
  { key: 'address', label: 'Address', sort: 'address', get: j => j.address || '' },
  { key: 'job_id', label: 'Job ID', sort: 'job_id', get: j => j.job_code || String(j.id) },
  { key: 'name', label: 'Name', sort: 'name', get: j => jobTitle(j) },
  { key: 'contact', label: 'Contact', get: j => j.customer_name || '' },
  { key: 'value', label: 'Value', sort: 'value', get: (j, c) => (c.hideMoney ? '' : money(j.price_cents)) },
  { key: 'workflow', label: 'Workflow', get: (j, c) => c.workflow || '' },
  { key: 'stage', label: 'Stage', get: j => j.status || '' },
  { key: 'close', label: 'Close date', sort: 'close', get: j => isoDay(j.close_date) },
  { key: 'lead_source', label: 'Lead source', get: j => j.lead_source || '' },
  { key: 'assignees', label: 'Assignees', get: (j, c) => (c.assignees?.[j.id] || []).join(', ') || [j.sales_rep, j.crew].filter(Boolean).join(', ') },
  { key: 'owner', label: 'Job owner', get: (j, c) => (j.owner_user_id != null ? c.owners?.get(String(j.owner_user_id)) || '' : '') },
  { key: 'tasks', label: 'Tasks', get: (j, c) => { const t = c.tasks?.[j.id]; return t ? taskSummaryText(t) : ''; } },
  { key: 'reports', label: 'Reports', get: (j, c) => String(c.docs?.[j.id]?.reports || '') },
  { key: 'proposals', label: 'Proposals', get: (j, c) => (c.docs?.[j.id]?.proposal ? String(c.docs[j.id].proposal).replace(/_/g, ' ') : '') },
  { key: 'tags', label: 'Tags', get: (j, c) => (c.labels?.[j.id] || []).map(l => l.name).join(', ') },
  { key: 'created', label: 'Created', sort: 'created', get: j => isoDay(j.created_at) },
]);
export const DEFAULT_LIST_COLUMNS = Object.freeze(['updated', 'in_stage', 'address', 'job_id', 'contact', 'value', 'stage', 'assignees']);
export function listColumnsOf(input) {
  const set = new Set(list(input));
  const out = LIST_COLUMNS.map(c => c.key).filter(k => set.has(k));
  return out.length ? out : DEFAULT_LIST_COLUMNS.slice();
}
// -> { head: [{key,label,sort}], rows: [{ id, cells: [text] }] }
export function listGrid(jobs, columns, ctx = {}) {
  const cols = listColumnsOf(columns).map(k => LIST_COLUMNS.find(c => c.key === k));
  return { head: cols.map(c => ({ key: c.key, label: c.label, sort: c.sort || '' })), rows: jobs.map(j => ({ id: j.id, cells: cols.map(c => String(c.get(j, ctx) ?? '')) })) };
}
// Click a header: same field flips direction, a new field starts ascending for text and descending for time / value.
export function nextSort(current, field) {
  const cur = sortKeyOf(current); const curField = cur.slice(0, cur.lastIndexOf('_')); const curDir = cur.slice(cur.lastIndexOf('_') + 1);
  const sorted = key => (Object.hasOwn(SORTS, key) ? key : null);
  if (curField === field) return sorted(`${field}_${curDir === 'asc' ? 'desc' : 'asc'}`) || cur;
  const textual = ['address', 'name', 'job_id'].includes(field);
  return sorted(`${field}_${textual ? 'asc' : 'desc'}`) || cur;
}

// ---------- row actions and the delete guard (RX-w1-24, RX-w1-45) ----------
// resources = { reports, proposals, invoices, paid }; a job with filed resources is moved to the trash only after an explicit check.
// Stress #10 (Dec 9): a paid job (recorded A/R payments or a paid invoice) can never be trashed or archived —
// the same rule assertJobNotPaid enforces server-side with 409 cannot_trash_paid_job; the guard says it up front.
export function deleteGuard(resources = {}) {
  if (Number(resources.paid || 0) > 0) return { ok: false, reason: "This job has recorded payments or a paid invoice, so it can't be trashed or archived. Paid jobs stay on the board so the money trail is never lost." };
  const held = [['measurement', resources.reports], ['proposal', resources.proposals], ['invoice', resources.invoices]].filter(([, n]) => Number(n) > 0);
  if (!held.length) return { ok: true, reason: '' };
  return { ok: false, reason: `This job still has ${held.map(([k, n]) => `${n} ${k}${Number(n) === 1 ? '' : 's'}`).join(', ')}. Open the job to archive it instead, or remove those first.` };
}
export function rowActions(job, { projectId, perms = {}, resources = {} } = {}) {
  const base = `/field/job?project=${projectId}&job=${job.id}`;
  const out = [{ key: 'view', label: 'View', href: `${base}&tab=overview` }];
  if (perms.jobs_edit !== false) {
    out.push({ key: 'reassign', label: 'Reassign', href: `${base}&tab=people` });
    out.push({ key: 'report', label: 'Order measurement', href: `${base}&tab=measure` });
    out.push({ key: 'proposal', label: 'Create proposal', href: `${base}&tab=proposals` });
    const g = deleteGuard(resources);
    out.push({ key: 'trash', label: 'Move to trash', href: `${base}&tab=overview#danger`, disabled: !g.ok, reason: g.reason });
  }
  return out;
}
export const createdVia = j => `Created via: ${creationSourceLabel(j.creation_source)}${isoDay(j.created_at) ? `, ${isoDay(j.created_at)}` : ''}`;

// Used by cardChips / listGrid for the task counts (RX-w1-33).
export function taskSummary(tasks = [], today = '') {
  const s = { completed: 0, pending: 0, total: 0, overdue: 0, blocking: 0 };
  for (const t of tasks) {
    s.total += 1;
    if (t.completed_at) { s.completed += 1; continue; }
    s.pending += 1;
    if (t.is_blocking) s.blocking += 1;
    const d = isoDay(t.due_at instanceof Date ? t.due_at : String(t.due_at || '').replace(' ', 'T')); if (d && today && d < today) s.overdue += 1;
  }
  return s;
}
export const taskSummaryText = t => (!t.total ? '' : `${t.completed}/${t.total}${t.overdue ? `, ${t.overdue} overdue` : ''}${t.blocking ? `, ${t.blocking} blocking` : ''}`);
