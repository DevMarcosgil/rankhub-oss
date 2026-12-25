// src/field/jobs-org.js
// Projects organization for the Jobs lane (migration 095): the CompanyCam "Projects" rows, where a CompanyCam project
// is a RankHub job (field_jobs). Labels, manual and smart groups, job templates, merging, trash (deleted_at) with
// restore and owner-only permanent delete, starring, custom fields, the Job Map (Leaflet + OpenStreetMap, Nominatim
// geocoding behind GEOCODE_ENABLED=1) and the Job Timeline. Same rules as src/field/store.js: every function takes a
// scope { workspaceId, projectId, userId, role? }; every write lands in field_log with one of LOG_KINDS; a job in the
// trash is refused by every write until it is restored; nothing here invents a number.
//
// Smart group rules are evaluated in JS over the project's live jobs (store.listJobs, at most 500 rows) rather than in
// SQL: the rule set is small (status in, label in, created between, has no price, city equals), the city rule needs the
// address heuristic below, and the board already holds the same rows, so one pass costs nothing extra.
import { cityOf } from './address.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { jobFilterSql, requireJobAccess } from './job-access.js';
import fs from 'node:fs'; // BUG-015: purge unlinks stored files
import path from 'node:path';
import * as filesMod from './files.js';
import * as books from '../books/hooks.js'; // Books P2: a purge reverses the purged lines' ledger entries
import { cleanQuery, queryOk, fromGoogle, fromNominatim, SUGGEST_LIMIT } from './address-suggest.js'; // address boxes: suggestions through the same geocoder
import { queueSync } from './sync-outbox.js'; // 114: trash / restore / delete reach the Roofing Books as a Status (never a row delete)
import {
  writeLog, retryTx, createJob, addChecklistToJob, listJobs, STATUSES, TYPES, DATE_FIELDS, LABELS,
  dateOf, fmtDate, businessDay, businessTime, money, assertJobNotPaid,
} from './store.js';

export const LOG_KINDS = ['label', 'group', 'template', 'merge', 'trash', 'star', 'custom_field'];
export const GROUP_KINDS = ['manual', 'smart'];
export const FIELD_KINDS = ['text', 'number', 'date', 'select', 'checkbox'];
export const RULE_KEYS = ['status_in', 'label_in', 'created_from', 'created_to', 'no_price', 'city'];
export const DEFAULT_LABEL_COLOR = '#6b7280';
// Realty field RF4: a Turn job with an open turnover stays live (src/pm/turnovers.js refuseOpenTurnover). Lazy: that
// module imports src/field/store.js.
const pmTurns = () => import('../pm/turnovers.js');
const SOURCES = ['app', 'import', 'chat', 'sheet'];
const COLOR = /^#[0-9a-f]{6}$/;

// ---- small helpers (private copies of the store's, so store.js keeps its own surface) ----
function sourceOf(input) {
  const s = input.source ?? 'app';
  if (!SOURCES.includes(s)) fail(400, `Source must be one of: ${SOURCES.join(', ')}`);
  return s;
}
function boolOf(v, label = 'Value') {
  if (v === true || v === 1 || /^(1|true|on|yes)$/i.test(String(v))) return 1;
  if (v === false || v === 0 || v == null || /^(0|false|off|no|)$/i.test(String(v))) return 0;
  fail(400, `${label} must be 1 or 0`);
}
function pick(v, list, label) {
  const s = String(v).trim().toLowerCase();
  const hit = list.find(x => x.toLowerCase() === s);
  if (!hit) fail(400, `${label} must be one of: ${list.join(', ')}`);
  return hit;
}
// Ids from a form (repeated field), an array, a comma list or a JSON array string. Blanks are dropped, duplicates collapsed.
export function idsOf(v, label = 'Id') {
  if (v == null || v === '') return [];
  let list = v;
  if (typeof v === 'string' && v.trim().startsWith('[')) { try { list = JSON.parse(v); } catch { fail(400, `${label} list is not valid`); } }
  list = [].concat(list).flatMap(x => String(x).split(',')).map(x => x.trim()).filter(Boolean);
  return [...new Set(list.map(x => idOf(x, label)))];
}
const plural = (n, w) => `${n} ${n === 1 ? w : w.endsWith('y') ? `${w.slice(0, -1)}ies` : `${w}s`}`;
const jsonOf = (v, fallback) => { if (v == null) return fallback; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return fallback; } };
const colorOf = v => {
  if (v == null || String(v).trim() === '') return DEFAULT_LABEL_COLOR;
  const s = String(v).trim().toLowerCase();
  if (!COLOR.test(s)) fail(400, 'Color must be a hex color like #1d4ed8');
  return s;
};

// A job of this project, locked for the transaction. By default a trashed or archived job is refused the way
// store.lockJob does; the trash and star lanes relax that one flag at a time.
async function lockJob(db, scope, jobId, { allowArchived = false, allowTrashed = false } = {}) {
  const row = await db.get('SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Job not found');
  await requireJobAccess(scope, row.id, 'Job not found', db); // BUG-002: assigned-only roles; read inside this transaction (6-connection pool)
  if (row.deleted_at && !allowTrashed) fail(409, 'This job is in the trash. Restore it first.');
  if (row.archived_at && !allowArchived) fail(409, 'This job is archived.');
  return row;
}
const SCOPE = 'workspace_id=? AND project_id=?';
const scoped = alias => `${alias}.workspace_id=? AND ${alias}.project_id=?`;
const scopeArgs = scope => [scope.workspaceId, scope.projectId];

// ================= Labels =================
export async function listLabels(scope) {
  const rows = await q(`SELECT l.*, (SELECT COUNT(*) FROM field_job_label_links k JOIN field_jobs j ON j.id=k.job_id WHERE k.label_id=l.id AND j.deleted_at IS NULL) AS used
    FROM field_job_labels l WHERE ${scoped('l')} ORDER BY l.name, l.id LIMIT 200`, scopeArgs(scope));
  return rows.map(r => ({ ...r, used: Number(r.used) }));
}
async function lockLabel(db, scope, id) {
  const row = await db.get(`SELECT * FROM field_job_labels WHERE id=? AND ${SCOPE} FOR UPDATE`, [idOf(id, 'Label'), ...scopeArgs(scope)]);
  if (!row) fail(404, 'Label not found');
  return row;
}
async function nameTaken(db, scope, name, exceptId = 0) {
  return db.get(`SELECT id FROM field_job_labels WHERE ${SCOPE} AND LOWER(name)=LOWER(?) AND id<>?`, [...scopeArgs(scope), name, exceptId]);
}
export async function createLabel(scope, input) {
  const name = str(input.name, { max: 60, min: 1, label: 'Label name' });
  const color = colorOf(input.color);
  return tx(async db => {
    if (await nameTaken(db, scope, name)) fail(409, `Label "${name}" already exists`);
    const r = await db.run(`INSERT INTO field_job_labels (workspace_id, project_id, name, color) VALUES (?,?,?,?)`, [...scopeArgs(scope), name, color]);
    await activity(db, scope, 'field.label.created', r.insertId, name);
    return { id: r.insertId, name, color };
  });
}
export async function updateLabel(scope, input) {
  return tx(async db => {
    const l = await lockLabel(db, scope, input.label_id);
    const name = input.name === undefined ? l.name : str(input.name, { max: 60, min: 1, label: 'Label name' });
    const color = input.color === undefined ? l.color : colorOf(input.color);
    if (await nameTaken(db, scope, name, l.id)) fail(409, `Label "${name}" already exists`);
    await db.run('UPDATE field_job_labels SET name=?, color=? WHERE id=?', [name, color, l.id]);
    await activity(db, scope, 'field.label.updated', l.id, name);
    return { id: l.id, name, color };
  });
}
// Deleting a label takes it off every job; each job that had it gets a Job Log line.
export async function deleteLabel(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const l = await lockLabel(db, scope, input.label_id);
    const jobs = await db.all(`SELECT j.id FROM field_job_label_links k JOIN field_jobs j ON j.id=k.job_id WHERE k.label_id=? AND ${scoped('j')}`, [l.id, ...scopeArgs(scope)]);
    await db.run('DELETE FROM field_job_label_links WHERE label_id=?', [l.id]);
    await db.run('DELETE FROM field_job_labels WHERE id=?', [l.id]);
    for (const j of jobs) await writeLog(db, scope, j.id, 'label', `Label removed: ${l.name} (label deleted)`, { source });
    await activity(db, scope, 'field.label.deleted', l.id, l.name);
    return { id: l.id, name: l.name, jobs: jobs.length };
  });
}
// job_id -> [{ id, name, color }] for every live label link in the project (board cards, groups, smart rules).
export async function labelsByJob(scope) {
  const rows = await q(`SELECT k.job_id, l.id, l.name, l.color FROM field_job_label_links k JOIN field_job_labels l ON l.id=k.label_id WHERE ${scoped('l')} ORDER BY l.name, l.id`, scopeArgs(scope));
  const out = {};
  for (const r of rows) (out[r.job_id] ||= []).push({ id: r.id, name: r.name, color: r.color });
  return out;
}
async function labelsOfJob(exec, scope, jobId) {
  return exec(`SELECT l.id, l.name, l.color FROM field_job_label_links k JOIN field_job_labels l ON l.id=k.label_id WHERE k.job_id=? AND ${scoped('l')} ORDER BY l.name, l.id`, [jobId, ...scopeArgs(scope)]);
}
async function ownedLabels(db, scope, ids) {
  if (!ids.length) return [];
  const rows = await db.all(`SELECT id, name, color FROM field_job_labels WHERE id IN (?) AND ${SCOPE}`, [ids, ...scopeArgs(scope)]);
  if (rows.length !== ids.length) fail(404, 'Label not found');
  return rows;
}
// Replace the job's label set (the Job page posts the whole checkbox list; no box checked clears every label).
export async function setJobLabels(scope, input) {
  const source = sourceOf(input);
  const ids = idsOf(input.label_ids, 'Label');
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const wanted = await ownedLabels(db, scope, ids);
    const before = await labelsOfJob(db.all, scope, job.id);
    const beforeIds = new Set(before.map(l => Number(l.id)));
    const wantedIds = new Set(wanted.map(l => Number(l.id)));
    const add = wanted.filter(l => !beforeIds.has(Number(l.id)));
    const drop = before.filter(l => !wantedIds.has(Number(l.id)));
    if (!add.length && !drop.length) return { job_id: job.id, labels: before, changed: false };
    for (const l of drop) await db.run('DELETE FROM field_job_label_links WHERE job_id=? AND label_id=?', [job.id, l.id]);
    for (const l of add) await db.run('INSERT IGNORE INTO field_job_label_links (job_id, label_id) VALUES (?,?)', [job.id, l.id]);
    const names = list => list.map(l => l.name).join(', ') || '(none)';
    await writeLog(db, scope, job.id, 'label', `Labels: ${names(before)} → ${names(wanted)}`, { source });
    return { job_id: job.id, labels: wanted.sort((a, b) => a.name.localeCompare(b.name, 'en')), changed: true };
  });
}
// One label on or off a job (board card chip, chat).
export async function toggleJobLabel(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const [l] = await ownedLabels(db, scope, [idOf(input.label_id, 'Label')]);
    const has = await db.get('SELECT 1 AS x FROM field_job_label_links WHERE job_id=? AND label_id=?', [job.id, l.id]);
    const on = input.on === undefined ? !has : Boolean(boolOf(input.on, 'On'));
    if (Boolean(has) === on) return { job_id: job.id, label_id: l.id, on, changed: false };
    if (on) await db.run('INSERT IGNORE INTO field_job_label_links (job_id, label_id) VALUES (?,?)', [job.id, l.id]);
    else await db.run('DELETE FROM field_job_label_links WHERE job_id=? AND label_id=?', [job.id, l.id]);
    await writeLog(db, scope, job.id, 'label', `Label ${on ? 'added' : 'removed'}: ${l.name}`, { source });
    return { job_id: job.id, label_id: l.id, on, changed: true };
  });
}

// ================= Groups (manual and smart) =================
// City from a free-text address like "112 Main St, Richmond KY 40475" or "9 Oak Ln, Lexington, KY": the segment after
// the first comma with a trailing state and ZIP stripped. One-segment addresses have no city. Heuristic, not a parser.
// One shared parser (src/field/address.js, live check 10/12), so group rules and the Map agree.
export { cityOf };
// Rules from a JSON body (input.rules) or the group form (rule_status[], rule_label[], rule_created_from, rule_created_to,
// rule_no_price, rule_city). Unknown keys are refused; empty rules are dropped; null when nothing is left.
export function rulesOf(input) {
  let src = {};
  if (input.rules !== undefined && input.rules !== '') {
    src = jsonOf(input.rules, null);
    if (!src || typeof src !== 'object' || Array.isArray(src)) fail(400, 'Rules must be a JSON object');
    for (const k of Object.keys(src)) if (!RULE_KEYS.includes(k)) fail(400, `Unknown rule "${k}". Rules: ${RULE_KEYS.join(', ')}`);
  } else {
    src = { status_in: input.rule_status, label_in: input.rule_label, created_from: input.rule_created_from, created_to: input.rule_created_to, no_price: input.rule_no_price, city: input.rule_city };
  }
  const out = {};
  const statuses = [].concat(src.status_in ?? []).flatMap(x => String(x).split(',')).map(s => s.trim()).filter(Boolean);
  if (statuses.length) out.status_in = [...new Set(statuses.map(s => pick(s, STATUSES, 'Status')))];
  const labels = idsOf(src.label_in, 'Label');
  if (labels.length) out.label_in = labels;
  const from = dateOf(src.created_from, 'Created from'); const to = dateOf(src.created_to, 'Created to');
  if (from) out.created_from = from;
  if (to) out.created_to = to;
  if (from && to && from > to) fail(400, 'Created from must be on or before Created to');
  if (src.no_price !== undefined && boolOf(src.no_price, 'No price')) out.no_price = true;
  const city = str(src.city, { max: 80, label: 'City' });
  if (city) out.city = city;
  return Object.keys(out).length ? out : null;
}
// Does one job (a store.listJobs row) satisfy every rule? labelIds = the job's label ids.
export function matchesRules(job, rules, labelIds = []) {
  if (!rules) return false;
  if (rules.status_in && !rules.status_in.includes(job.status)) return false;
  if (rules.label_in && !rules.label_in.some(id => labelIds.map(Number).includes(Number(id)))) return false;
  if (rules.created_from || rules.created_to) {
    const day = businessDay(new Date(job.created_at)).date;
    if (rules.created_from && day < rules.created_from) return false;
    if (rules.created_to && day > rules.created_to) return false;
  }
  if (rules.no_price && job.price_cents != null) return false;
  if (rules.city && cityOf(job.address).toLowerCase() !== rules.city.toLowerCase()) return false;
  return true;
}
export function describeRules(rules, labelsById = {}) {
  if (!rules) return 'no rules';
  const parts = [];
  if (rules.status_in) parts.push(`status is ${rules.status_in.join(' or ')}`);
  if (rules.label_in) parts.push(`has label ${rules.label_in.map(id => labelsById[id]?.name || `#${id}`).join(' or ')}`);
  if (rules.created_from && rules.created_to) parts.push(`created ${rules.created_from} to ${rules.created_to}`);
  else if (rules.created_from) parts.push(`created on or after ${rules.created_from}`);
  else if (rules.created_to) parts.push(`created on or before ${rules.created_to}`);
  if (rules.no_price) parts.push('has no price');
  if (rules.city) parts.push(`city is ${rules.city}`);
  return parts.join(' · ');
}
const shapeGroup = r => ({ ...r, rules: r.kind === 'smart' ? jsonOf(r.rules, null) : null });
async function lockGroup(db, scope, id) {
  const row = await db.get(`SELECT * FROM field_job_groups WHERE id=? AND ${SCOPE} FOR UPDATE`, [idOf(id, 'Group'), ...scopeArgs(scope)]);
  if (!row) fail(404, 'Group not found');
  return shapeGroup(row);
}
async function readGroup(scope, id) {
  const row = await one(`SELECT * FROM field_job_groups WHERE id=? AND ${SCOPE}`, [idOf(id, 'Group'), ...scopeArgs(scope)]);
  if (!row) fail(404, 'Group not found');
  return shapeGroup(row);
}
// Member job ids of a manual group among the live jobs passed in; a smart group's members are the jobs its rules pick.
function membersOf(group, jobs, labelsBy, manualIds) {
  if (group.kind === 'smart') return jobs.filter(j => matchesRules(j, group.rules, (labelsBy[j.id] || []).map(l => l.id)));
  const ids = new Set((manualIds[group.id] || []).map(Number));
  return jobs.filter(j => ids.has(Number(j.id)));
}
async function manualLinks(scope) {
  const rows = await q(`SELECT k.group_id, k.job_id FROM field_job_group_links k JOIN field_job_groups g ON g.id=k.group_id WHERE ${scoped('g')}`, scopeArgs(scope));
  const out = {};
  for (const r of rows) (out[r.group_id] ||= []).push(Number(r.job_id));
  return out;
}
// Every group with its member count over the live jobs (opts.jobs / opts.labelsBy let the board reuse what it loaded).
export async function listGroups(scope, opts = {}) {
  const [rows, jobs, labelsBy, links] = await Promise.all([
    q(`SELECT * FROM field_job_groups WHERE ${SCOPE} ORDER BY name, id LIMIT 200`, scopeArgs(scope)),
    opts.jobs || listJobs(scope, {}), opts.labelsBy || labelsByJob(scope), manualLinks(scope),
  ]);
  const labelsById = Object.fromEntries(Object.values(labelsBy).flat().map(l => [l.id, l]));
  return rows.map(shapeGroup).map(g => ({ ...g, count: membersOf(g, jobs, labelsBy, links).length, rules_text: g.kind === 'smart' ? describeRules(g.rules, labelsById) : null }));
}
export async function groupJobs(scope, groupId, opts = {}) {
  const group = await readGroup(scope, groupId);
  const [jobs, labelsBy, links] = await Promise.all([opts.jobs || listJobs(scope, {}), opts.labelsBy || labelsByJob(scope), manualLinks(scope)]);
  const labelsById = Object.fromEntries(Object.values(labelsBy).flat().map(l => [l.id, l]));
  return { group: { ...group, rules_text: group.kind === 'smart' ? describeRules(group.rules, labelsById) : null }, jobs: membersOf(group, jobs, labelsBy, links) };
}
// Groups one job sits in: manual by link, smart by evaluating the rules against that job.
export async function groupsForJob(scope, job, labelIds) {
  const rows = await q(`SELECT g.*, (SELECT 1 FROM field_job_group_links k WHERE k.group_id=g.id AND k.job_id=?) AS linked FROM field_job_groups g WHERE ${scoped('g')} ORDER BY g.name, g.id`, [job.id, ...scopeArgs(scope)]);
  return rows.map(shapeGroup).filter(g => (g.kind === 'manual' ? Number(g.linked) === 1 : matchesRules(job, g.rules, labelIds))).map(({ linked, ...g }) => g);
}
export async function createGroup(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Group name' });
  const kind = pick(input.kind ?? 'manual', GROUP_KINDS, 'Kind');
  const rules = kind === 'smart' ? rulesOf(input) : null;
  if (kind === 'smart' && !rules) fail(400, 'A smart group needs at least one rule');
  return tx(async db => {
    if (await db.get(`SELECT id FROM field_job_groups WHERE ${SCOPE} AND LOWER(name)=LOWER(?)`, [...scopeArgs(scope), name])) fail(409, `Group "${name}" already exists`);
    const r = await db.run('INSERT INTO field_job_groups (workspace_id, project_id, name, kind, rules) VALUES (?,?,?,?,?)', [...scopeArgs(scope), name, kind, rules ? JSON.stringify(rules) : null]);
    await activity(db, scope, 'field.group.created', r.insertId, `${name} (${kind})`);
    return { id: r.insertId, name, kind, rules };
  });
}
// Rename and, for a smart group, replace the rules (the editor posts the whole rule form). Kind never changes.
export async function updateGroup(scope, input) {
  return tx(async db => {
    const g = await lockGroup(db, scope, input.group_id);
    const name = input.name === undefined ? g.name : str(input.name, { max: 120, min: 1, label: 'Group name' });
    let rules = g.rules;
    if (g.kind === 'smart') {
      rules = rulesOf(input) ?? g.rules;
      if (!rules) fail(400, 'A smart group needs at least one rule');
    }
    if (await db.get(`SELECT id FROM field_job_groups WHERE ${SCOPE} AND LOWER(name)=LOWER(?) AND id<>?`, [...scopeArgs(scope), name, g.id])) fail(409, `Group "${name}" already exists`);
    await db.run('UPDATE field_job_groups SET name=?, rules=? WHERE id=?', [name, rules ? JSON.stringify(rules) : null, g.id]);
    await activity(db, scope, 'field.group.updated', g.id, name);
    return { id: g.id, name, kind: g.kind, rules };
  });
}
export async function deleteGroup(scope, input) {
  return tx(async db => {
    const g = await lockGroup(db, scope, input.group_id);
    await db.run('DELETE FROM field_job_group_links WHERE group_id=?', [g.id]);
    await db.run('DELETE FROM field_job_groups WHERE id=?', [g.id]);
    await activity(db, scope, 'field.group.deleted', g.id, g.name);
    return { id: g.id, name: g.name };
  });
}
export async function addJobToGroup(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const g = await lockGroup(db, scope, input.group_id);
    if (g.kind !== 'manual') fail(400, 'A smart group picks its own jobs from its rules');
    const job = await lockJob(db, scope, input.job_id);
    const r = await db.run('INSERT IGNORE INTO field_job_group_links (group_id, job_id) VALUES (?,?)', [g.id, job.id]);
    if (!r.affectedRows) return { group_id: g.id, job_id: job.id, changed: false };
    await writeLog(db, scope, job.id, 'group', `Added to group "${g.name}"`, { source });
    return { group_id: g.id, job_id: job.id, changed: true };
  });
}
export async function removeJobFromGroup(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const g = await lockGroup(db, scope, input.group_id);
    if (g.kind !== 'manual') fail(400, 'A smart group picks its own jobs from its rules');
    const job = await lockJob(db, scope, input.job_id);
    const r = await db.run('DELETE FROM field_job_group_links WHERE group_id=? AND job_id=?', [g.id, job.id]);
    if (!r.affectedRows) return { group_id: g.id, job_id: job.id, changed: false };
    await writeLog(db, scope, job.id, 'group', `Removed from group "${g.name}"`, { source });
    return { group_id: g.id, job_id: job.id, changed: true };
  });
}

// ================= Job templates =================
// defaults: { status, type, description, lead_source, crew, labels: [label ids], checklist_templates: [checklist template ids] }.
export const TEMPLATE_TEXT = { description: 5000, lead_source: 60, crew: 120 };
async function defaultsOf(db, scope, input) {
  const src = input.defaults !== undefined && input.defaults !== '' ? jsonOf(input.defaults, null) : input;
  if (!src || typeof src !== 'object' || Array.isArray(src)) fail(400, 'Defaults must be a JSON object');
  const out = {};
  if (src.status) out.status = pick(src.status, STATUSES, 'Status');
  if (src.type) out.type = pick(src.type, TYPES, 'Type');
  for (const [k, max] of Object.entries(TEMPLATE_TEXT)) { const v = str(src[k], { max, label: LABELS[k] || k }); if (v) out[k] = v; }
  const labelIds = idsOf(src.labels ?? src.label_ids, 'Label');
  if (labelIds.length) { await ownedLabels(db, scope, labelIds); out.labels = labelIds; }
  const clIds = idsOf(src.checklist_templates ?? src.checklist_template_ids, 'Checklist template');
  if (clIds.length) {
    const rows = await db.all(`SELECT id FROM field_checklist_templates WHERE id IN (?) AND ${SCOPE} AND archived_at IS NULL`, [clIds, ...scopeArgs(scope)]);
    if (rows.length !== clIds.length) fail(404, 'Checklist template not found (or archived)');
    out.checklist_templates = clIds;
  }
  return out;
}
async function attachTemplateNames(rows, scope) {
  const labelIds = [...new Set(rows.flatMap(t => t.defaults.labels || []))];
  const clIds = [...new Set(rows.flatMap(t => t.defaults.checklist_templates || []))];
  const [labels, cls] = await Promise.all([
    labelIds.length ? q(`SELECT id, name, color FROM field_job_labels WHERE id IN (?) AND ${SCOPE}`, [labelIds, ...scopeArgs(scope)]) : [],
    clIds.length ? q(`SELECT id, name, archived_at FROM field_checklist_templates WHERE id IN (?) AND ${SCOPE}`, [clIds, ...scopeArgs(scope)]) : [],
  ]);
  const lb = Object.fromEntries(labels.map(l => [l.id, l])); const cb = Object.fromEntries(cls.map(c => [c.id, c]));
  for (const t of rows) {
    t.labels = (t.defaults.labels || []).map(id => lb[id]).filter(Boolean);
    t.checklist_templates = (t.defaults.checklist_templates || []).map(id => cb[id]).filter(Boolean);
  }
  return rows;
}
const shapeTemplate = r => ({ ...r, defaults: jsonOf(r.defaults, {}) || {} });
export async function listJobTemplates(scope, input = {}) {
  const [rows, said] = await Promise.all([
    q(`SELECT t.* FROM field_job_templates t WHERE ${scoped('t')} AND t.archived_at ${input.archived ? 'IS NOT NULL' : 'IS NULL'} ORDER BY t.name, t.id LIMIT 200`, scopeArgs(scope)),
    q(`SELECT said FROM field_log WHERE ${SCOPE} AND kind='template' ORDER BY id DESC LIMIT 5000`, scopeArgs(scope)),
  ]);
  // "Used" counts the Job Log lines this template wrote when a job was created from it.
  const used = name => said.filter(r => r.said.startsWith(`Created from template "${name}"`)).length;
  return attachTemplateNames(rows.map(r => ({ ...shapeTemplate(r), used: used(r.name) })), scope);
}
export async function readJobTemplate(scope, id) {
  const row = await one(`SELECT * FROM field_job_templates WHERE id=? AND ${SCOPE}`, [idOf(id, 'Template'), ...scopeArgs(scope)]);
  if (!row) fail(404, 'Template not found');
  return (await attachTemplateNames([shapeTemplate(row)], scope))[0];
}
export async function createJobTemplate(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Template name' });
  return tx(async db => {
    const defaults = await defaultsOf(db, scope, input);
    if (await db.get(`SELECT id FROM field_job_templates WHERE ${SCOPE} AND LOWER(name)=LOWER(?)`, [...scopeArgs(scope), name])) fail(409, `Template "${name}" already exists`);
    const r = await db.run('INSERT INTO field_job_templates (workspace_id, project_id, name, defaults) VALUES (?,?,?,?)', [...scopeArgs(scope), name, JSON.stringify(defaults)]);
    await activity(db, scope, 'field.job_template.created', r.insertId, name);
    return { id: r.insertId, name, defaults };
  });
}
// The editor posts the whole form: a default left blank is removed.
export async function updateJobTemplate(scope, input) {
  return tx(async db => {
    const t = await db.get(`SELECT * FROM field_job_templates WHERE id=? AND ${SCOPE} FOR UPDATE`, [idOf(input.template_id, 'Template'), ...scopeArgs(scope)]);
    if (!t) fail(404, 'Template not found');
    if (t.archived_at) fail(409, 'This template is archived. Restore it first.');
    const name = input.name === undefined ? t.name : str(input.name, { max: 120, min: 1, label: 'Template name' });
    const defaults = await defaultsOf(db, scope, input);
    if (await db.get(`SELECT id FROM field_job_templates WHERE ${SCOPE} AND LOWER(name)=LOWER(?) AND id<>?`, [...scopeArgs(scope), name, t.id])) fail(409, `Template "${name}" already exists`);
    await db.run('UPDATE field_job_templates SET name=?, defaults=? WHERE id=?', [name, JSON.stringify(defaults), t.id]);
    await activity(db, scope, 'field.job_template.updated', t.id, name);
    return { id: t.id, name, defaults };
  });
}
export async function archiveJobTemplate(scope, input) {
  return tx(async db => {
    const t = await db.get(`SELECT * FROM field_job_templates WHERE id=? AND ${SCOPE} FOR UPDATE`, [idOf(input.template_id, 'Template'), ...scopeArgs(scope)]);
    if (!t) fail(404, 'Template not found');
    await db.run(`UPDATE field_job_templates SET archived_at=${input.restore ? 'NULL' : 'NOW()'} WHERE id=?`, [t.id]);
    await activity(db, scope, input.restore ? 'field.job_template.restored' : 'field.job_template.archived', t.id, t.name);
    return { id: t.id, archived: !input.restore };
  });
}
// A new job from a template: what the form sent wins, the template fills the rest (status, type, description, lead
// source, crew), the template's labels go on, and each checklist template is added through store.addChecklistToJob
// (its own transaction after the job exists, exactly as the Job page does it). A checklist template archived since the
// job template was saved is skipped and named in the result, never a failure.
export async function createJobFromTemplate(scope, input) {
  const source = sourceOf(input);
  const tpl = await readJobTemplate(scope, input.template_id);
  if (tpl.archived_at) fail(409, 'That job template is archived.');
  const d = tpl.defaults;
  const jobInput = { ...input };
  delete jobInput.template_id; delete jobInput.action;
  for (const k of ['status', 'type', 'description', 'lead_source', 'crew']) if ((jobInput[k] === undefined || jobInput[k] === '') && d[k]) jobInput[k] = d[k];
  const job = await retryTx(async db => {
    const j = await createJob(db, scope, jobInput);
    const labels = await ownedLabels(db, scope, d.labels || []);
    for (const l of labels) await db.run('INSERT IGNORE INTO field_job_label_links (job_id, label_id) VALUES (?,?)', [j.id, l.id]);
    await writeLog(db, scope, j.id, 'template', `Created from template "${tpl.name}"${labels.length ? `; labels: ${labels.map(l => l.name).join(', ')}` : ''}`, { source });
    return j;
  });
  const checklists = []; const skipped = [];
  for (const id of d.checklist_templates || []) {
    try { checklists.push(await addChecklistToJob(scope, { job_id: job.id, template_id: id, source })); }
    catch (e) { if (!e.crm) throw e; skipped.push({ template_id: id, reason: e.message }); }
  }
  return { ...job, template: tpl.name, checklists: checklists.length, checklists_skipped: skipped };
}

// ================= Merge =================
// Tables whose rows belong to one job and travel to the survivor. field_log goes too: the survivor's Job Log then holds
// both histories, and the merged job gets one closing line of its own.
// r10 drive (BUG-012): photos, before/after pairs, photo reports and photo comments travel too (they stayed on the
// trashed duplicate before). A moved photo bumps its revision so an edit form open on the old job gets a 409.
// Operational records follow their parent job. Public access grants and posted Books entries retain their original identity.
const LINKED_RECORDS = {
  crm_tasks: 'task', crm_appointments: 'appointment', field_calendar_events: 'calendar event', field_requests: 'service request',
  field_documents: 'document', field_document_folders: 'document folder', field_job_folders: 'job folder', field_form_fills: 'form response',
  field_work_orders: 'work order', field_material_orders: 'material order', field_measures: 'measurement', field_fence_measurements: 'fence measurement',
  field_proposals: 'proposal', field_estimates: 'estimate', field_scope_packages: 'scope package',
  field_commissions: 'commission', field_budgets: 'budget', field_job_insurance: 'insurance record',
  field_claim_coverages: 'claim coverage', field_claim_assignments: 'claim assignment',
  field_claim_milestones: 'claim milestone', field_claim_forms: 'claim form',
};
const MOVED_TABLES = { ...LINKED_RECORDS, field_bids: 'bid option', field_costs: 'costing line', field_ap: 'payable', field_ar: 'receivable', field_log: 'log entry', field_checklists: 'checklist', field_time_entries: 'time entry',
  field_photos: 'photo', field_photo_pairs: 'photo pair', field_photo_reports: 'photo report', field_photo_comments: 'photo comment',
  field_stock_locations: 'stock location', field_stock_transfers: 'stock transfer',
  field_plans: 'maintenance plan', field_plan_visits: 'plan visit' }; // r13-field: plans and their visits follow a merge
const BUMPS_REVISION = new Set(['field_photos', 'field_measures', 'field_fence_measurements', 'field_proposals', 'field_estimates', 'field_work_orders', 'field_material_orders', 'field_scope_packages', 'field_job_insurance']);
const OPTIONAL_MOVED = [...Object.keys(LINKED_RECORDS), 'field_plans', 'field_plan_visits', 'field_stock_locations', 'field_stock_transfers'];
const FILL_TEXT = ['company', 'address', 'lead_source', 'sales_rep', 'crew', 'description'];
export async function mergeJobs(scope, input) {
  const source = sourceOf(input);
  const survivorId = idOf(input.job_id, 'Job');
  const mergedId = idOf(input.merge_job_id, 'Job to merge');
  if (survivorId === mergedId) fail(400, 'Pick a different job to merge into this one');
  await requireJobAccess(scope, survivorId); await requireJobAccess(scope, mergedId); // BUG-002: assigned-only roles
  return tx(async db => {
    // Lock in id order so two merges of the same pair never deadlock.
    const [a, b] = [survivorId, mergedId].sort((x, y) => x - y);
    const rowA = await db.get('SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [a, ...scopeArgs(scope)]);
    const rowB = await db.get('SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [b, ...scopeArgs(scope)]);
    const survivor = a === survivorId ? rowA : rowB; const merged = a === survivorId ? rowB : rowA;
    if (!survivor) fail(404, 'Job not found');
    if (!merged) fail(404, 'Job to merge not found');
    if (merged.deleted_at && Number(merged.merged_into_id) === survivor.id) {
      return { job_id: survivor.id, merged_job_id: merged.id, merged_job_code: merged.job_code, already_merged: true, moved: {}, filled: [] };
    }
    if (survivor.deleted_at) fail(409, 'This job is in the trash. Restore it first.');
    if (survivor.archived_at) fail(409, 'This job is archived.');
    if (merged.deleted_at) fail(409, `${merged.job_code} is in the trash. Restore it first.`);
    if (merged.archived_at) fail(409, `${merged.job_code} is archived.`);
    await (await pmTurns()).refuseOpenTurnover(db, scope, merged.id, 'merged into another job'); // realty field RF4
    if (!survivor.contact_id || Number(survivor.contact_id) !== Number(merged.contact_id)) {
      fail(409, 'Both jobs must have the same primary customer before they can be merged.');
    }
    const survivorPicked = await db.get('SELECT id FROM field_bids WHERE job_id=? AND picked=1 LIMIT 1', [survivor.id]);
    const moved = {};
    for (const t of Object.keys(MOVED_TABLES)) {
      try {
        const r = await db.run(`UPDATE ${t} SET job_id=?${BUMPS_REVISION.has(t) ? ', revision=revision+1' : ''} WHERE job_id=? AND workspace_id=? AND project_id=?`, [survivor.id, merged.id, ...scopeArgs(scope)]);
        moved[t] = r.affectedRows;
      } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') fail(409, `Both jobs contain a conflicting ${MOVED_TABLES[t]}. Resolve it before merging.`);
        throw err;
      }
    }
    // r13-field: the plan tables only show in `moved` when something actually travelled, so a merge of two plan-less
    // jobs answers exactly as it did before round 13.
    for (const t of OPTIONAL_MOVED) if (!moved[t]) delete moved[t];
    // 104: estimates and invoices tied to the merged job (crm_documents.field_job_id) follow it to the survivor.
    // No-op when migration 104 is not applied (the column does not exist yet).
    if (await db.get("SELECT 1 AS x FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='crm_documents' AND column_name='field_job_id'")) {
      moved.crm_documents = (await db.run('UPDATE crm_documents SET field_job_id=? WHERE field_job_id=? AND workspace_id=? AND project_id=?', [survivor.id, merged.id, ...scopeArgs(scope)])).affectedRows;
    }
    // Only one picked bid option per job: the survivor's own pick stays, options that came over are unpicked.
    if (survivorPicked) await db.run('UPDATE field_bids SET picked=0 WHERE job_id=? AND id<>?', [survivor.id, survivorPicked.id]);
    const copyLinks = async (table, key) => {
      const r = await db.run(`INSERT IGNORE INTO ${table} (job_id, ${key}) SELECT ?, ${key} FROM ${table} WHERE job_id=?`, [survivor.id, merged.id]);
      await db.run(`DELETE FROM ${table} WHERE job_id=?`, [merged.id]);
      return r.affectedRows;
    };
    moved.labels = await copyLinks('field_job_label_links', 'label_id');
    moved.groups = await copyLinks('field_job_group_links', 'group_id');
    // Contact links are address-book metadata. Separate collaborator grants remain bound to the original job.
    const linked = await db.get('SELECT COUNT(DISTINCT contact_id) AS n FROM field_job_contacts WHERE workspace_id=? AND project_id=? AND job_id IN (?,?)', [...scopeArgs(scope), survivor.id, merged.id]);
    if (Number(linked.n) > 30) fail(409, 'The merged job would exceed the limit of 30 extra contacts.');
    const contacts = await db.run(`INSERT IGNORE INTO field_job_contacts (workspace_id, project_id, job_id, contact_id, label, created_by, created_at)
      SELECT workspace_id, project_id, ?, contact_id, label, created_by, created_at FROM field_job_contacts
      WHERE workspace_id=? AND project_id=? AND job_id=?`, [survivor.id, ...scopeArgs(scope), merged.id]);
    await db.run('DELETE FROM field_job_contacts WHERE workspace_id=? AND project_id=? AND job_id=?', [...scopeArgs(scope), merged.id]);
    if (contacts.affectedRows) moved.contacts = contacts.affectedRows;
    // Custom values: the survivor's value wins; a field blank on the survivor takes the merged job's value.
    const cv = await db.run('INSERT IGNORE INTO field_job_custom_values (job_id, field_id, value) SELECT ?, field_id, value FROM field_job_custom_values WHERE job_id=?', [survivor.id, merged.id]);
    await db.run('DELETE FROM field_job_custom_values WHERE job_id=?', [merged.id]);
    moved.custom_values = cv.affectedRows;
    // Blank survivor fields take the merged job's; a filled survivor field is never overwritten.
    const fill = {};
    for (const k of FILL_TEXT) if (!survivor[k] && merged[k]) fill[k] = merged[k];
    for (const k of ['price_cents', 'squares', 'estimated_minutes', 'lat', 'lng', 'location_id']) if (survivor[k] == null && merged[k] != null) fill[k] = merged[k];
    for (const k of DATE_FIELDS) if (survivor[k] == null && merged[k] != null) fill[k] = fmtDate(merged[k]);
    if (!survivor.type && merged.type) fill.type = merged.type;
    if (merged.opportunity_id) {
      await db.run('UPDATE field_jobs SET opportunity_id=NULL WHERE id=?', [merged.id]);
      if (!survivor.opportunity_id) fill.opportunity_id = merged.opportunity_id;
    }
    if (!Number(survivor.starred) && Number(merged.starred)) fill.starred = 1;
    const cols = Object.keys(fill);
    await db.run(`UPDATE field_jobs SET ${cols.map(c => `${c}=?, `).join('')}revision=revision+1, updated_by=? WHERE id=?`, [...cols.map(c => fill[c]), source, survivor.id]);
    await (await import('./job-people.js')).mergePeople(db, scope, survivor, merged); // R5a: the merged job's people join the survivor's
    await db.run('UPDATE field_jobs SET merged_into_id=?, deleted_at=NOW(), revision=revision+1, updated_by=? WHERE id=?', [survivor.id, source, merged.id]);
    const counts = Object.entries(MOVED_TABLES).filter(([t]) => moved[t]).map(([t, w]) => plural(moved[t], w));
    if (moved.labels) counts.push(plural(moved.labels, 'label'));
    if (moved.groups) counts.push(plural(moved.groups, 'group'));
    if (moved.contacts) counts.push(plural(moved.contacts, 'extra contact'));
    if (moved.custom_values) counts.push(plural(moved.custom_values, 'custom value'));
    if (moved.crm_documents) counts.push(plural(moved.crm_documents, 'estimate/invoice document')); // 104
    const filledWords = cols.filter(c => c !== 'opportunity_id' && c !== 'starred').map(c => `${LABELS[c] || c} ${c === 'price_cents' ? money(fill[c]) : fill[c]}`);
    await writeLog(db, scope, survivor.id, 'merge', `Merged ${merged.job_code} into ${survivor.job_code}: ${counts.join(', ') || 'no lines'} moved${filledWords.length ? `; filled from it: ${filledWords.join(', ')}` : ''}`, { source });
    await writeLog(db, scope, merged.id, 'merge', `Merged into ${survivor.job_code}; this job is in the trash and its lines are on ${survivor.job_code}`, { source });
    await activity(db, scope, 'field.job.merged', survivor.id, `${merged.job_code} → ${survivor.job_code}`);
    return { job_id: survivor.id, merged_job_id: merged.id, merged_job_code: merged.job_code, already_merged: false, moved, filled: cols };
  });
}

// ================= Trash =================
export async function trashJob(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id, { allowArchived: true, allowTrashed: true });
    if (job.deleted_at) return { id: job.id, job_code: job.job_code, changed: false };
    await assertJobNotPaid(db, scope, job); // stress #20: paid jobs refuse the trash (409)
    await (await pmTurns()).refuseOpenTurnover(db, scope, job.id, 'moved to the trash'); // realty field RF4
    await db.run('UPDATE field_jobs SET deleted_at=NOW(), revision=revision+1, updated_by=? WHERE id=?', [source, job.id]);
    await writeLog(db, scope, job.id, 'trash', `Moved ${job.job_code} to the trash`, { source });
    await queueSync(db, scope, 'job', job.id, { op: 'void', source, payload: { job_code: job.job_code } });
    await activity(db, scope, 'field.job.trashed', job.id, job.job_code);
    return { id: job.id, job_code: job.job_code, changed: true };
  });
}
export async function restoreJob(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id, { allowArchived: true, allowTrashed: true });
    if (!job.deleted_at) fail(409, 'This job is not in the trash.');
    await db.run('UPDATE field_jobs SET deleted_at=NULL, revision=revision+1, updated_by=? WHERE id=?', [source, job.id]);
    let note = '';
    if (job.merged_into_id) {
      const into = await db.get('SELECT job_code FROM field_jobs WHERE id=?', [job.merged_into_id]);
      note = ` (it was merged into ${into?.job_code || `job #${job.merged_into_id}`}; its lines stay there)`;
    }
    await writeLog(db, scope, job.id, 'trash', `Restored ${job.job_code} from the trash${note}`, { source });
    await queueSync(db, scope, 'job', job.id, { source });
    await activity(db, scope, 'field.job.restored', job.id, job.job_code);
    return { id: job.id, job_code: job.job_code, merged_into_id: job.merged_into_id };
  });
}
// Permanent delete: owner only (scope.role), and only for a job already in the trash. Every line the job owns goes with
// it; a project-level Job Log line (job_id NULL) records what was deleted, since the job's own log is gone.
export async function purgeJob(scope, input) {
  const source = sourceOf(input);
  if (scope.role !== 'owner') fail(403, 'Only the workspace owner can delete a job permanently.');
  const out = await tx(async db => {
    const job = await lockJob(db, scope, input.job_id, { allowArchived: true, allowTrashed: true });
    if (!job.deleted_at) fail(409, 'Move the job to the trash first; only a job in the trash can be deleted permanently.');
    const customer = await db.get('SELECT name FROM crm_contacts WHERE id=?', [job.contact_id]);
    const counts = {};
    // BUG-015 (r11-jobs): every job-keyed table is deleted or detached, so no row points at the purged id. A table a
    // deployment does not have yet (errno 1146) is skipped. Stored files (photos, documents, PDFs) are unlinked after
    // commit when no other row still names them.
    const run = async (sql, args) => { try { return (await db.run(sql, args)).affectedRows; } catch (e) { if (e.errno === 1146 || e.errno === 1054) return 0; throw e; } };
    const all = async (sql, args) => { try { return await db.all(sql, args); } catch (e) { if (e.errno === 1146 || e.errno === 1054) return []; throw e; } };
    const W = [job.id, scope.workspaceId];
    const jobScope = [job.id, ...scopeArgs(scope)];
    const inList = ids => ids.map(() => '?').join(',');
    // Never remove funding, signed documents or posted totals along with an old trashed job.
    // Lock these rows until commit. A failed check rolls back the entire purge.
    const retained = [
      ['field_job_loans', 'field_job_id', "status <> 'draft' OR requested_cents<>0 OR approved_cents<>0 OR progress_draw_cents<>0 OR final_draw_cents<>0 OR application_ref<>''"],
      ['pack_a_jn_financial_summaries', 'job_id', 'estimate_total_cents IS NOT NULL OR approved_total_cents IS NOT NULL OR invoiced_total_cents IS NOT NULL OR collected_total_cents IS NOT NULL OR cost_total_cents IS NOT NULL'],
      ['va_cover_proposals', 'job_id', "status <> 'draft' OR signed_at IS NOT NULL OR signed_total_cents IS NOT NULL OR signed_by_name IS NOT NULL"],
      ['va_auto_work_orders', 'job_id', 'signed_total_cents IS NOT NULL'],
      ['va_material_buy_lists', 'job_id', "status <> 'draft'"],
      ['ros_job_change_requests', 'job_id', "status <> 'pending_approval'"],
    ];
    for (const [table, column, protect] of retained) {
      const rows = await db.all(`SELECT (${protect}) AS protected_record FROM ${table} WHERE ${column}=? AND workspace_id=? AND project_id=? FOR UPDATE`, jobScope);
      if (rows.some(r => Number(r.protected_record))) fail(409, 'This job has financial or committed records and cannot be permanently deleted.');
    }
    for (const [table, column] of retained) {
      counts[table] = (await db.run(`DELETE FROM ${table} WHERE ${column}=? AND workspace_id=? AND project_id=?`, jobScope)).affectedRows;
    }
    // Detach history where the schema supports it. Limit cleanup to the known job references.
    for (const table of ['ccam_activity_feed', 'ccam_geofence_events', 'ccam_offline_sync_queue', 'ccam_photo_annotations',
      'ccam_photo_comments', 'clay_growth_draft_queues', 'clay_ops_signals_and_clocks', 'field_canvass_pins',
      'pack_a_cotality_scopes', 'pack_a_roofr_assets', 'pack_a_social_post_drafts', 'pack_a_takeoff_documents',
      'pack_b_bluebeam_sets', 'pack_b_companycam_checklists']) {
      counts[table] = await run(`UPDATE ${table} SET job_id=NULL WHERE job_id=? AND workspace_id=? AND project_id=?`, jobScope);
    }
    for (const [table, column] of [['bid_packages', 'field_job_id'], ['field_measure_order_insurance', 'field_job_id'],
      ['clay_realty_ops_records', 'related_job_id'], ['field_jobs', 'reported_from_job_id'],
      ['field_maintenance_rules', 'last_job_id'], ['pack_a_booking_requests', 'linked_job_id']]) {
      counts[table + '_detached'] = await run(`UPDATE ${table} SET ${column}=NULL WHERE ${column}=? AND workspace_id=? AND project_id=?`, jobScope);
    }
    // Keep the call's unique conversion key with no live job (job IDs are positive).
    counts.calls_detached = await run('UPDATE ros_call_jobs SET job_id=0 WHERE job_id=? AND workspace_id=? AND project_id=?', jobScope);
    counts.followups_retired = await run('UPDATE ros_service_followups SET active=0, job_id=NULL WHERE job_id=? AND workspace_id=? AND project_id=?', jobScope);
    for (const table of ['ccam_before_after_pairs', 'ccam_field_pages', 'ccam_generated_reports', 'ccam_guest_upload_links',
      'ccam_project_timelines', 'ccam_walkthrough_notes', 'field_photo_checklists', 'seo_job_flywheel_drafts',
      'rankhub_note_history', 'rankhub_native_notes', 'ros_job_brief_revisions',
      'va_interior_scope_checklists', 'va_proposal_photo_routine']) {
      counts[table] = await run(`DELETE FROM ${table} WHERE job_id=? AND workspace_id=? AND project_id=?`, jobScope);
    }
    const photos = await all('SELECT id, storage_path, preview_path FROM field_photos WHERE job_id=? AND workspace_id=?', W);
    const docRows = await all('SELECT id, storage_key FROM field_documents WHERE job_id=? AND workspace_id=?', W);
    const measures = await all("SELECT id, source, pdf_path, JSON_UNQUOTE(JSON_EXTRACT(image_scale, '$.storage_key')) AS image_key FROM field_measures WHERE job_id=? AND workspace_id=?", W);
    const proposals = await all('SELECT id, document_id, pdf_path, signed_pdf_path FROM field_proposals WHERE job_id=? AND workspace_id=? AND project_id=? FOR UPDATE', jobScope);
    const cos = proposals.length ? await all(`SELECT id, pdf_path FROM field_change_orders WHERE workspace_id=? AND proposal_id IN (${inList(proposals)})`, [scope.workspaceId, ...proposals.map(x => x.id)]) : [];
    // Books P2: every cost, A/P and A/R line is reversed in the ledger before its row goes, exactly as removeLine does,
    // so a purge never leaves an entry with no source row behind it (a no-op until the project's ledger is live).
    for (const [line, t] of [['cost', 'field_costs'], ['ap', 'field_ap'], ['ar', 'field_ar']]) {
      for (const r of await all(`SELECT id FROM ${t} WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY id`, [job.id, ...scopeArgs(scope)])) {
        await books.fieldLineRemoved(db, scope, line, r.id);
      }
    }
    // Realty field RF4: the checklist items of this job (an inspection's checklist lives on its job) may be named as the
    // evidence of a deposit deduction; read them before the checklists go so those deductions can be detached below.
    const itemIds = (await all('SELECT i.id FROM field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id WHERE c.job_id=? AND c.workspace_id=?', W)).map(x => x.id);
    counts.checklist_items = await run('DELETE i FROM field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id WHERE c.job_id=? AND c.workspace_id=?', W);
    for (const t of ['field_checklists', 'field_time_entries', 'field_bids', 'field_costs', 'field_ap', 'field_ar', 'field_log']) {
      counts[t] = await run(`DELETE FROM ${t} WHERE job_id=? AND workspace_id=? AND project_id=?`, [job.id, ...scopeArgs(scope)]);
    }
    for (const t of ['field_job_label_links', 'field_job_group_links', 'field_job_custom_values']) counts[t] = await run(`DELETE FROM ${t} WHERE job_id=?`, [job.id]);
    // r13-field: the job's maintenance plans, their visits and invoice-draft rows (a draft crm_documents invoice is a job
    // document: it is detached below like every other one, never deleted with money on it).
    const planRows = await all('SELECT id FROM field_plans WHERE job_id=? AND workspace_id=?', W);
    if (planRows.length) await run(`DELETE FROM field_plan_invoices WHERE workspace_id=? AND plan_id IN (${inList(planRows)})`, [scope.workspaceId, ...planRows.map(x => x.id)]);
    counts.field_plan_visits = await run('DELETE FROM field_plan_visits WHERE job_id=? AND workspace_id=?', W);
    counts.field_plans = await run('DELETE FROM field_plans WHERE job_id=? AND workspace_id=?', W);
    // Photos and what hangs off them.
    if (photos.length) {
      const ids = photos.map(x => x.id);
      await run(`DELETE FROM field_photo_tags WHERE photo_id IN (${inList(ids)})`, ids);
      await run(`DELETE FROM field_photo_comments WHERE workspace_id=? AND photo_id IN (${inList(ids)})`, [scope.workspaceId, ...ids]);
      await run(`DELETE FROM field_photo_pairs WHERE workspace_id=? AND (before_photo_id IN (${inList(ids)}) OR after_photo_id IN (${inList(ids)}))`, [scope.workspaceId, ...ids, ...ids]);
      // r12 BQ-24: a task pinned to one of these photos outlives the job (detached below) but stops naming the photo.
      await run(`UPDATE crm_tasks SET photo_id=NULL WHERE workspace_id=? AND photo_id IN (${inList(ids)})`, [scope.workspaceId, ...ids]);
    }
    for (const t of ['field_photo_comments', 'field_photo_pairs', 'field_photo_reports', 'field_photos', 'field_share_links', 'field_notices',
      'field_job_assignments', 'field_job_people', 'field_job_contacts', 'field_collaborators', 'field_commissions', 'field_budgets', 'field_job_insurance', 'field_fence_measurements',
      'field_claim_coverages', 'field_claim_assignments', 'field_claim_milestones', 'field_claim_forms']) {
      counts[t] = (counts[t] || 0) + await run(`DELETE FROM ${t} WHERE job_id=? AND workspace_id=?`, W);
    }
    // Documents (the Documents tab) and their folders.
    if (docRows.length) await run(`DELETE FROM field_document_sign_requests WHERE workspace_id=? AND document_id IN (${inList(docRows)})`, [scope.workspaceId, ...docRows.map(d => d.id)]);
    counts.field_documents = await run('DELETE FROM field_documents WHERE job_id=? AND workspace_id=?', W);
    counts.field_document_folders = await run('DELETE FROM field_document_folders WHERE job_id=? AND workspace_id=?', W);
    // 493 / 496 / 445: form fills and photo-or-document folders belong to this job; a request that became
    // this job keeps its row and drops the job_id. All three are workspace- and project-scoped so another
    // tenant's or job's rows are left alone. crm_bulk_job_items.job_id is crm_bulk_jobs.id (src/crm/bulk-jobs-w48.js),
    // not field_jobs.id, so those rows are not deleted here.
    counts.field_form_fills = await run('DELETE FROM field_form_fills WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, ...scopeArgs(scope)]);
    const folderIds = (await all('SELECT id FROM field_job_folders WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, ...scopeArgs(scope)])).map(x => x.id);
    if (folderIds.length) {
      await run(`UPDATE field_photos SET job_folder_id=NULL WHERE workspace_id=? AND job_folder_id IN (${inList(folderIds)})`, [scope.workspaceId, ...folderIds]);
      await run(`UPDATE field_documents SET job_folder_id=NULL WHERE workspace_id=? AND job_folder_id IN (${inList(folderIds)})`, [scope.workspaceId, ...folderIds]);
    }
    counts.field_job_folders = await run('DELETE FROM field_job_folders WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, ...scopeArgs(scope)]);
    // Keep balances and transfer history when a job is permanently removed.
    counts.stock_locations_detached = await run('UPDATE field_stock_locations SET job_id=NULL WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, ...scopeArgs(scope)]);
    counts.stock_transfers_detached = await run('UPDATE field_stock_transfers SET job_id=NULL WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, ...scopeArgs(scope)]);
    counts.field_requests_detached = await run('UPDATE field_requests SET job_id=NULL WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, ...scopeArgs(scope)]);
    // Proposals, their change orders and the proposal's CRM document (with its lines). A proposal document that carries
    // a recorded payment is kept and only detached below, so no money record is lost.
    if (proposals.length) {
      const pids = proposals.map(x => x.id);
      for (const table of ['field_quote_change_requests', 'field_quote_followup_log']) {
        counts[table] = await run(`DELETE FROM ${table} WHERE workspace_id=? AND project_id=? AND proposal_id IN (${inList(pids)})`, [...scopeArgs(scope), ...pids]);
      }
      await run(`UPDATE field_chat_messages SET proposal_id=NULL WHERE workspace_id=? AND proposal_id IN (${inList(pids)})`, [scope.workspaceId, ...pids]);
      counts.field_change_orders = await run(`DELETE FROM field_change_orders WHERE workspace_id=? AND proposal_id IN (${inList(pids)})`, [scope.workspaceId, ...pids]);
      counts.field_proposals = await run(`DELETE FROM field_proposals WHERE workspace_id=? AND id IN (${inList(pids)})`, [scope.workspaceId, ...pids]);
      for (const x of proposals) {
        if ((await all('SELECT id FROM crm_manual_payments WHERE document_id=? LIMIT 1', [x.document_id])).length) continue;
        await run('DELETE FROM crm_document_lines WHERE document_id=?', [x.document_id]);
        await run("DELETE FROM crm_documents WHERE id=? AND workspace_id=? AND kind='proposal'", [x.document_id, scope.workspaceId]);
      }
    }
    // Migration 334 (estimating): the job's estimates with their areas and lines.
    const estIds = (await all('SELECT id FROM field_estimates WHERE job_id=? AND workspace_id=?', W)).map(x => x.id);
    if (estIds.length) for (const t of ['field_estimate_items', 'field_estimate_areas']) counts[t] = await run(`DELETE FROM ${t} WHERE workspace_id=? AND estimate_id IN (${inList(estIds)})`, [scope.workspaceId, ...estIds]);
    counts.field_estimates = await run('DELETE FROM field_estimates WHERE job_id=? AND workspace_id=?', W);
    // Migration 335 (plan takeoff): plan sheets and markups carry measure_id, not job_id, so they go per plan measure; their
    // raster / thumbnail JPEG keys are unlinked after commit with the same still-used check as the other keys.
    const planKeys = [];
    const plans = measures.filter(m => m.source === 'plan');
    if (plans.length) {
      const { deletePlanRows } = await import('./plan.js'); // run-time import: plan.js reaches store.js, which imports this file
      for (const m of plans) {
        try { planKeys.push(...await deletePlanRows(db, scope, m.id)); } catch (e) { if (e.errno !== 1146) throw e; }
      }
    }
    counts.field_measures = await run('DELETE FROM field_measures WHERE job_id=? AND workspace_id=?', W);
    // Material orders (with their lines), work orders, the Camera geofence and idempotency keys (r11 money + photos), and
    // the customer portal links (r12 BQ-22): a purged job's portal URL is gone, not left as a revoked row naming the id.
    const mats = await all('SELECT id FROM field_material_orders WHERE job_id=? AND workspace_id=?', W);
    if (mats.length) await run(`DELETE FROM field_material_order_lines WHERE workspace_id=? AND order_id IN (${inList(mats)})`, [scope.workspaceId, ...mats.map(m => m.id)]);
    // A booking and a CRM task survive the job. Their job/quote links go with the deleted record.
    for (const table of ['field_job_codes', 'field_blocking_tasks', 'field_booking_job_links', 'field_quote_change_requests']) {
      counts[table] = (counts[table] || 0) + await run(`DELETE FROM ${table} WHERE field_job_id=? AND workspace_id=? AND project_id=?`, jobScope);
    }
    // Lock the source events while removing their recurrence rules. CRM appointments are detached below.
    const events = await all('SELECT id FROM field_calendar_events WHERE job_id=? AND workspace_id=? AND project_id=? FOR UPDATE', jobScope);
    if (events.length) {
      counts.field_calendar_recurrences = await run(`DELETE r FROM field_calendar_recurrences r
        JOIN field_calendar_events e ON e.id=r.source_event_id AND e.workspace_id=r.workspace_id AND e.project_id=r.project_id
        WHERE e.job_id=? AND e.workspace_id=? AND e.project_id=?`, jobScope);
    }
    counts.field_calendar_events = await run('DELETE FROM field_calendar_events WHERE job_id=? AND workspace_id=? AND project_id=?', jobScope);
    // ---- r13-photos ---- field_ai_proposals (139): AI checklist/to-do suggestions for this job go with it.
    for (const t of ['field_material_orders', 'field_work_orders', 'field_job_geofences', 'field_idempotency', 'field_portal_links', 'field_ai_proposals', 'field_photo_automation_runs']) {
      counts[t] = await run(`DELETE FROM ${t} WHERE job_id=? AND workspace_id=?`, W);
    }
    // Migration 246 (sub bidding): the job's scope packages go with it, with their checklist, files, invites, bids and bid lines.
    const scopePkgs = (await all('SELECT id FROM field_scope_packages WHERE job_id=? AND workspace_id=?', W)).map(x => x.id);
    if (scopePkgs.length) {
      const pq = `package_id IN (${inList(scopePkgs)})`;
      const scopeBids = (await all(`SELECT id FROM field_scope_bids WHERE workspace_id=? AND ${pq}`, [scope.workspaceId, ...scopePkgs])).map(x => x.id);
      if (scopeBids.length) counts.field_scope_bid_items = await run(`DELETE FROM field_scope_bid_items WHERE workspace_id=? AND bid_id IN (${inList(scopeBids)})`, [scope.workspaceId, ...scopeBids]);
      for (const t of ['field_scope_bids', 'field_scope_invites', 'field_scope_files', 'field_scope_items']) counts[t] = await run(`DELETE FROM ${t} WHERE workspace_id=? AND ${pq}`, [scope.workspaceId, ...scopePkgs]);
    }
    counts.field_scope_packages = await run('DELETE FROM field_scope_packages WHERE job_id=? AND workspace_id=?', W);
    // r13 review: stars on this job and on its photos (field_stars has ref_id, not job_id) go with it.
    await run("DELETE FROM field_stars WHERE workspace_id=? AND kind='job' AND ref_id=?", [scope.workspaceId, job.id]);
    if (photos.length) await run(`DELETE FROM field_stars WHERE workspace_id=? AND kind='photo' AND ref_id IN (${inList(photos)})`, [scope.workspaceId, ...photos.map(x => x.id)]);
    // Realty field RF4 (227/228): an inspection is its checklist on this job and a turnover is this job's Turn card, so both
    // go with the job (a trashed job never carries an open turnover: trashJob refuses it), with the turnover's deposit
    // deductions. A deduction on another turnover that names one of this job's photos or checklist items, and a move-out
    // compared with one of these inspections, stop naming them.
    const insp = await all('SELECT id FROM pm_inspections WHERE job_id=? AND workspace_id=?', W);
    if (insp.length) await run(`UPDATE pm_inspections SET compare_to_id=0 WHERE workspace_id=? AND compare_to_id IN (${inList(insp)})`, [scope.workspaceId, ...insp.map(x => x.id)]);
    counts.pm_inspections = await run('DELETE FROM pm_inspections WHERE job_id=? AND workspace_id=?', W);
    const turns = await all('SELECT id FROM pm_turnovers WHERE job_id=? AND workspace_id=?', W);
    if (turns.length) counts.pm_deposit_deductions = await run(`DELETE FROM pm_deposit_deductions WHERE workspace_id=? AND turnover_id IN (${inList(turns)})`, [scope.workspaceId, ...turns.map(x => x.id)]);
    counts.pm_turnovers = await run('DELETE FROM pm_turnovers WHERE job_id=? AND workspace_id=?', W);
    if (photos.length) await run(`UPDATE pm_deposit_deductions SET photo_id=NULL WHERE workspace_id=? AND photo_id IN (${inList(photos)})`, [scope.workspaceId, ...photos.map(x => x.id)]);
    if (itemIds.length) await run(`UPDATE pm_deposit_deductions SET inspection_item_id=NULL WHERE workspace_id=? AND inspection_item_id IN (${inList(itemIds)})`, [scope.workspaceId, ...itemIds]);
    // A bank rule that tags its lines with this job keeps working without the tag (0 = no job, migration 225).
    counts.books_bank_rules_detached = await run('UPDATE books_bank_rules SET job_id=0 WHERE job_id=? AND workspace_id=?', W);
    // Books PR 7a (migration 234): a budget typed for this job means nothing without it; the whole-book budget stays.
    counts.books_budgets = await run('DELETE FROM books_budgets WHERE job_id=? AND workspace_id=?', W);
    // Records that outlive the job (CRM invoices and estimates, tasks, appointments, workflow history, sheet-sync links,
    // ledger lines' job tag, concierge moves, maintenance requests, Books receipts and mileage trips): detached.
    for (const [t, col] of [['crm_documents', 'field_job_id'], ['crm_tasks', 'job_id'], ['crm_workflow_events', 'job_id'], ['crm_workflow_runs', 'job_id'], ['field_sync_links', 'job_id'], ['books_journal_lines', 'job_id'],
      ['crm_appointments', 'job_id'], ['pm_requests', 'job_id'], ['books_receipts', 'job_id'], // Books PR 5: a receipt outlives the job (it may already be a bill)
      ['field_estimator_submissions', 'job_id'], // Instant Estimator (258): the lead record outlives the job card it made
      ['lead_events', 'job_id'], // Lead tracking: the register row outlives the job it created
      ['field_receptionist_calls', 'job_id'], // A receptionist call record outlives the job it was filed on
      ['books_mileage', 'job_id'], ['books_deal_costs', 'job_id'], ['books_realty_deals', 'job_id'], ['rf_showings', 'job_id']]) { // Books PR 6a/8 and Realty RF7: financial records and showings outlive the job
      counts[`${t}_detached`] = await run(`UPDATE ${t} SET ${col}=NULL WHERE ${col}=? AND workspace_id=?`, W);
    }
    // Inventory movements are permanent book history, but job_id uses 0 (not NULL) for unlinked movements.
    counts.books_inventory_moves_detached = await run('UPDATE books_inventory_moves SET job_id=0 WHERE job_id=? AND workspace_id=? AND project_id=?', [job.id, scope.workspaceId, scope.projectId]);
    // A concierge move names the provider's job; concierge_moves has from_/to_workspace_id, not workspace_id, and a job id
    // is unique across workspaces, so the job id alone finds it.
    counts.concierge_moves_detached = await run('UPDATE concierge_moves SET job_id=NULL WHERE job_id=?', [job.id]);
    // Photo Inbox (2026-10-23): a Google Photos pick aimed at this job keeps its history; anything it still imports lands unfiled.
    counts.field_gphotos_sessions_detached = await run('UPDATE field_gphotos_sessions SET job_id=NULL WHERE job_id=? AND workspace_id=?', W);
    // Jobs merged into this one keep their own rows but stop pointing at the deleted id.
    counts.merged_jobs_detached = await run('UPDATE field_jobs SET merged_into_id=NULL WHERE merged_into_id=?', [job.id]);
    await db.run('DELETE FROM field_jobs WHERE id=?', [job.id]);
    await queueSync(db, scope, 'job', job.id, { op: 'void', source, payload: { job_code: job.job_code } });
    const words = Object.entries(MOVED_TABLES).filter(([t]) => counts[t]).map(([t, w]) => plural(counts[t], w));
    await writeLog(db, scope, null, 'trash', `Permanently deleted ${job.job_code}${customer ? ` (${customer.name})` : ''}${job.address ? `, ${job.address}` : ''}${words.length ? `: ${words.join(', ')}` : ''}`, { source });
    await activity(db, scope, 'field.job.purged', job.id, job.job_code);
    const files = {
      rel: [...measures.map(m => m.pdf_path), ...proposals.flatMap(x => [x.pdf_path, x.signed_pdf_path]), ...cos.map(c => c.pdf_path)].filter(Boolean),
      photos: [...new Set(photos.flatMap(x => [x.storage_path, x.preview_path]).filter(Boolean))],
      keys: [...new Set([...docRows.map(d => d.storage_key), ...measures.map(m => m.image_key), ...planKeys].filter(Boolean))],
    };
    return { id: job.id, job_code: job.job_code, deleted: true, counts, files };
  });
  await unlinkPurged(out.files, scope.workspaceId);
  delete out.files;
  return out;
}
// After a purge commits: PDFs under FILE_STORAGE_DIR are per job, so they go; photo originals and document files are
// content-addressed and may be shared, so each is unlinked only when no row still names it.
async function unlinkPurged({ rel = [], photos = [], keys = [] } = {}, workspaceId = 0) {
  const gone = async p => { try { await fs.promises.unlink(p); } catch { /* already gone */ } };
  for (const r of rel) await gone(path.join(config.fileStorageDir, ...String(r).split('/')));
  for (const p of photos) {
    const used = await one('SELECT COUNT(*) AS n FROM field_photos WHERE storage_path=? OR preview_path=?', [p, p]).catch(() => ({ n: 1 }));
    if (!Number(used.n)) await gone(p);
  }
  for (const k of keys) {
    // Documents and image measures (r13 #22) share the content-addressed store, so both must be free of the key.
    const used = await one("SELECT (SELECT COUNT(*) FROM field_documents WHERE storage_key=?) + (SELECT COUNT(*) FROM field_measures WHERE JSON_UNQUOTE(JSON_EXTRACT(image_scale, '$.storage_key'))=?) AS n", [k, k]).catch(() => ({ n: 1 }));
    if (Number(used.n)) continue;
    // Plan sheet JPEGs (migration 335) live in the same store; storage keys are per workspace, so this workspace's sheets decide.
    const sheet = await one('SELECT COUNT(*) AS n FROM field_plan_pages WHERE workspace_id=? AND (raster_key=? OR thumb_key=?)', [workspaceId, k, k]).catch(() => ({ n: 1 }));
    if (Number(sheet.n)) continue;
    try { await gone(filesMod.localPath(k)); } catch { /* a bad key never touches the disk */ }
  }
}
// ---- Trash auto-delete: rolling 30 days from each job's own trash date (owner, Dec 20, 2026) ----
// A trashed job is permanently deleted 30 days after ITS deleted_at, through the same purgeJob path the
// owner's "Delete permanently" button uses (financial/commitment guards included). The Trash page shows
// each job's date so a restore can still beat it.
export const TRASH_AUTO_DELETE_DAYS = 30;
export function autoDeleteAt(deletedAt) {
  if (!deletedAt) return null;
  const t = new Date(deletedAt).getTime();
  if (!Number.isFinite(t)) return null;
  return new Date(t + TRASH_AUTO_DELETE_DAYS * 86400000);
}
export async function listTrash(scope) {
  const rows = await q(`SELECT j.*, c.name AS customer_name, m.job_code AS merged_into_code FROM field_jobs j
    LEFT JOIN crm_contacts c ON c.id=j.contact_id LEFT JOIN field_jobs m ON m.id=j.merged_into_id
    WHERE ${scoped('j')} AND j.deleted_at IS NOT NULL ORDER BY j.deleted_at DESC, j.id DESC LIMIT 500`, scopeArgs(scope));
  return rows.map(r => ({ ...r, auto_delete_at: autoDeleteAt(r.deleted_at)?.toISOString() ?? null }));
}

// Archived jobs (Dec 20, 2026): bulk Archive used to be one-way — the job left the board and no
// screen listed it or could bring it back (audit pass B, C20). This is the Trash pattern's twin:
// an Archived list + Restore (unarchive). Archive stays distinct from Trash: no auto-delete here.
export async function listArchived(scope) {
  return q(`SELECT j.*, c.name AS customer_name FROM field_jobs j
    LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE ${scoped('j')} AND j.archived_at IS NOT NULL AND j.deleted_at IS NULL ORDER BY j.archived_at DESC, j.id DESC LIMIT 500`, scopeArgs(scope));
}

export async function unarchiveJob(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id, { allowArchived: true });
    if (!job.archived_at) fail(409, 'This job is not archived.');
    await db.run('UPDATE field_jobs SET archived_at=NULL, revision=revision+1, updated_by=? WHERE id=? AND workspace_id=? AND project_id=?', [source, job.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, job.id, 'archive', `Restored ${job.job_code} from the archive`, { source });
    await queueSync(db, scope, 'job', job.id, { source });
    return { unarchived: true, job_id: job.id };
  });
}
// The scheduler's sweep (src/field/trash-purge.js, hourly from src/worker.js): every job at or past its
// auto-delete date, oldest first, bounded per pass. A job purgeJob refuses (protected financial records)
// is skipped and counted, never retried in a hot loop and never force-deleted.
export async function purgeExpiredTrash({ now = new Date(), limit = 50, log = () => {} } = {}) {
  const cutoff = new Date(now.getTime() - TRASH_AUTO_DELETE_DAYS * 86400000);
  // Scoped per workspace (gate rule 14): the sweep walks workspaces, then asks each one for its
  // due jobs; every delete still goes through purgeJob under that workspace's owner scope.
  const workspaces = await q('SELECT id FROM workspaces ORDER BY id');
  const due = [];
  for (const w of workspaces) {
    if (due.length >= limit) break;
    const rows = await q('SELECT id, workspace_id, project_id, job_code FROM field_jobs WHERE workspace_id=? AND deleted_at IS NOT NULL AND deleted_at <= ? ORDER BY deleted_at ASC, id ASC LIMIT ?', [w.id, cutoff, Math.max(1, Math.min(500, Number(limit) || 50)) - due.length]);
    due.push(...rows);
  }
  const out = { due: due.length, purged: 0, skipped: 0 };
  for (const row of due) {
    const owner = await one('SELECT id FROM users WHERE workspace_id=? AND role=? ORDER BY id LIMIT 1', [row.workspace_id, 'owner']);
    if (!owner) { out.skipped++; log('warn', `trash auto-delete: no owner on workspace ${row.workspace_id}, job ${row.id} kept`); continue; }
    try {
      await purgeJob({ workspaceId: Number(row.workspace_id), projectId: Number(row.project_id), userId: Number(owner.id), role: 'owner' }, { job_id: row.id });
      out.purged++;
      log('info', `trash auto-delete: purged ${row.job_code || `job ${row.id}`} (30 days in trash)`);
    } catch (e) {
      out.skipped++;
      log('warn', `trash auto-delete: job ${row.id} kept: ${e.message}`);
    }
  }
  return out;
}

// ================= Star =================
export async function setStar(scope, input) {
  const source = sourceOf(input);
  const starred = boolOf(input.starred, 'Starred');
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id, { allowArchived: true });
    if (Number(job.starred) === starred) return { id: job.id, starred, changed: false };
    await db.run('UPDATE field_jobs SET starred=? WHERE id=?', [starred, job.id]);
    await writeLog(db, scope, job.id, 'star', `${starred ? 'Starred' : 'Unstarred'} ${job.job_code}`, { source });
    return { id: job.id, starred, changed: true };
  });
}

// ================= Custom fields =================
function optionsOf(kind, v) {
  if (kind !== 'select') return null;
  const list = [...new Set([].concat(v ?? []).flatMap(x => String(x).split(/\r?\n|,/)).map(s => s.trim()).filter(Boolean))];
  if (!list.length) fail(400, 'A select field needs at least one option');
  if (list.length > 50) fail(400, 'At most 50 options');
  for (const o of list) if (o.length > 60) fail(400, 'An option is at most 60 characters');
  return list;
}
const shapeField = r => ({ ...r, options: jsonOf(r.options, null), show_on_card: Number(r.show_on_card), position: Number(r.position) });
export async function listCustomFields(scope, input = {}) {
  const rows = await q(`SELECT f.*, (SELECT COUNT(*) FROM field_job_custom_values v WHERE v.field_id=f.id) AS used FROM field_job_custom_fields f WHERE ${scoped('f')} AND f.archived_at ${input.archived ? 'IS NOT NULL' : 'IS NULL'} ORDER BY f.position, f.id LIMIT 100`, scopeArgs(scope));
  return rows.map(r => ({ ...shapeField(r), used: Number(r.used) }));
}
async function lockField(db, scope, id) {
  const row = await db.get(`SELECT * FROM field_job_custom_fields WHERE id=? AND ${SCOPE} FOR UPDATE`, [idOf(id, 'Field'), ...scopeArgs(scope)]);
  if (!row) fail(404, 'Field not found');
  return shapeField(row);
}
export async function createCustomField(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Field name' });
  const kind = pick(input.kind ?? 'text', FIELD_KINDS, 'Kind');
  const options = optionsOf(kind, input.options);
  const onCard = boolOf(input.show_on_card ?? 0, 'Show on card');
  return tx(async db => {
    if (await db.get(`SELECT id FROM field_job_custom_fields WHERE ${SCOPE} AND archived_at IS NULL AND LOWER(name)=LOWER(?)`, [...scopeArgs(scope), name])) fail(409, `Field "${name}" already exists`);
    const { p } = await db.get(`SELECT COALESCE(MAX(position), 0) AS p FROM field_job_custom_fields WHERE ${SCOPE}`, scopeArgs(scope));
    const r = await db.run('INSERT INTO field_job_custom_fields (workspace_id, project_id, name, kind, options, position, show_on_card) VALUES (?,?,?,?,?,?,?)', [...scopeArgs(scope), name, kind, options ? JSON.stringify(options) : null, Number(p) + 1, onCard]);
    await activity(db, scope, 'field.custom_field.created', r.insertId, `${name} (${kind})`);
    return { id: r.insertId, name, kind, options, show_on_card: onCard, position: Number(p) + 1 };
  });
}
// Rename, change the options of a select, toggle show_on_card, move (position). The kind never changes: values
// already typed would stop fitting; archive the field and create a new one instead.
export async function updateCustomField(scope, input) {
  return tx(async db => {
    const f = await lockField(db, scope, input.field_id);
    if (f.archived_at) fail(409, 'This field is archived. Restore it first.');
    if (input.kind !== undefined && pick(input.kind, FIELD_KINDS, 'Kind') !== f.kind) fail(400, 'A field keeps its kind; archive it and add a new field instead');
    const name = input.name === undefined ? f.name : str(input.name, { max: 80, min: 1, label: 'Field name' });
    const options = input.options === undefined ? f.options : optionsOf(f.kind, input.options);
    const onCard = input.show_on_card === undefined ? f.show_on_card : boolOf(input.show_on_card, 'Show on card');
    const position = input.position === undefined ? f.position : idOf(input.position, 'Position');
    if (await db.get(`SELECT id FROM field_job_custom_fields WHERE ${SCOPE} AND archived_at IS NULL AND LOWER(name)=LOWER(?) AND id<>?`, [...scopeArgs(scope), name, f.id])) fail(409, `Field "${name}" already exists`);
    await db.run('UPDATE field_job_custom_fields SET name=?, options=?, show_on_card=? WHERE id=?', [name, options ? JSON.stringify(options) : null, onCard, f.id]);
    // A new position slots the field in and renumbers the live fields 1..n, so two fields never share a slot.
    if (position !== f.position) {
      const live = (await db.all(`SELECT id FROM field_job_custom_fields WHERE ${SCOPE} AND archived_at IS NULL AND id<>? ORDER BY position, id FOR UPDATE`, [...scopeArgs(scope), f.id])).map(r => r.id);
      live.splice(Math.min(position, live.length + 1) - 1, 0, f.id);
      for (let i = 0; i < live.length; i++) await db.run('UPDATE field_job_custom_fields SET position=? WHERE id=?', [i + 1, live[i]]);
    }
    await activity(db, scope, 'field.custom_field.updated', f.id, name);
    return { id: f.id, name, kind: f.kind, options, show_on_card: onCard, position: position === f.position ? position : Math.min(position, (await db.get(`SELECT COUNT(*) AS n FROM field_job_custom_fields WHERE ${SCOPE} AND archived_at IS NULL`, scopeArgs(scope))).n) };
  });
}
// Archiving keeps every value (the Job page stops showing the field); restoring brings it back.
export async function archiveCustomField(scope, input) {
  return tx(async db => {
    const f = await lockField(db, scope, input.field_id);
    await db.run(`UPDATE field_job_custom_fields SET archived_at=${input.restore ? 'NULL' : 'NOW()'} WHERE id=?`, [f.id]);
    await activity(db, scope, input.restore ? 'field.custom_field.restored' : 'field.custom_field.archived', f.id, f.name);
    return { id: f.id, archived: !input.restore };
  });
}
// A typed value normalized for storage (null = blank) by the field's kind. Nothing is coerced silently: a number
// field refuses "about 12", a select refuses an option that is not on its list.
export function valueOf(field, raw) {
  if (raw == null || String(raw).trim() === '') return field.kind === 'checkbox' ? '0' : null;
  const s = String(raw).trim();
  switch (field.kind) {
    case 'number': { const n = Number(s.replace(/,/g, '')); if (!Number.isFinite(n)) fail(400, `${field.name} must be a number`); return String(n); }
    case 'date': return dateOf(s, field.name);
    case 'select': { const opt = (field.options || []).find(o => o.toLowerCase() === s.toLowerCase()); if (!opt) fail(400, `${field.name} must be one of: ${(field.options || []).join(', ')}`); return opt; }
    case 'checkbox': return String(boolOf(s, field.name));
    default: return str(s, { max: 2000, label: field.name });
  }
}
export const showValue = (field, v) => (v == null ? '' : field.kind === 'checkbox' ? (v === '1' ? 'yes' : 'no') : String(v));
// Save values for a job. Accepts input.values = { fieldId: raw } or form fields cf_<id>. A form posts every field it
// shows (input.cf_form=1), so a missing checkbox then means unchecked and a blank text means cleared; without
// cf_form, only the fields present in the input change.
export async function setCustomValues(scope, input) {
  const source = sourceOf(input);
  const values = input.values && typeof input.values === 'object' ? input.values : jsonOf(input.values, null) || {};
  for (const [k, v] of Object.entries(input)) { const m = /^cf_(\d+)$/.exec(k); if (m) values[m[1]] = v; }
  const whole = boolOf(input.cf_form ?? 0, 'Form');
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const fields = (await db.all(`SELECT * FROM field_job_custom_fields WHERE ${SCOPE} AND archived_at IS NULL ORDER BY position, id`, scopeArgs(scope))).map(shapeField);
    const current = Object.fromEntries((await db.all('SELECT field_id, value FROM field_job_custom_values WHERE job_id=?', [job.id])).map(r => [r.field_id, r.value]));
    const changes = [];
    for (const f of fields) {
      const raw = values[f.id] ?? values[String(f.id)];
      if (raw === undefined && !(whole && f.kind === 'checkbox')) continue;
      const next = valueOf(f, raw);
      const before = current[f.id] ?? null;
      const same = (before ?? (f.kind === 'checkbox' ? '0' : null)) === next;
      if (same) continue;
      if (next == null) await db.run('DELETE FROM field_job_custom_values WHERE job_id=? AND field_id=?', [job.id, f.id]);
      else await db.run('INSERT INTO field_job_custom_values (job_id, field_id, value) VALUES (?,?,?) ON DUPLICATE KEY UPDATE value=VALUES(value)', [job.id, f.id, next]);
      changes.push(`${f.name}: ${showValue(f, before) || '(blank)'} → ${showValue(f, next) || '(blank)'}`);
    }
    if (!changes.length) return { job_id: job.id, changed: 0 };
    await writeLog(db, scope, job.id, 'custom_field', changes.join('; '), { source });
    return { job_id: job.id, changed: changes.length };
  });
}
// The live fields with this job's value (null when blank), in position order, for the Job page form.
export async function customValuesForJob(scope, jobId) {
  const rows = await q(`SELECT f.*, v.value FROM field_job_custom_fields f LEFT JOIN field_job_custom_values v ON v.field_id=f.id AND v.job_id=?
    WHERE ${scoped('f')} AND f.archived_at IS NULL ORDER BY f.position, f.id`, [idOf(jobId, 'Job'), ...scopeArgs(scope)]);
  return rows.map(r => { const f = shapeField(r); return { ...f, value: r.value ?? null, display: showValue(f, r.value ?? null) }; });
}
// job_id -> [{ field_id, name, kind, value, display }] for fields marked show_on_card that hold a value (board cards).
export async function cardValuesByJob(scope) {
  const rows = await q(`SELECT v.job_id, f.id, f.name, f.kind, v.value FROM field_job_custom_values v JOIN field_job_custom_fields f ON f.id=v.field_id
    WHERE ${scoped('f')} AND f.archived_at IS NULL AND f.show_on_card=1 ORDER BY f.position, f.id`, scopeArgs(scope));
  const out = {};
  for (const r of rows) { if (r.value == null || (r.kind === 'checkbox' && r.value !== '1')) continue; (out[r.job_id] ||= []).push({ field_id: r.id, name: r.name, kind: r.kind, value: r.value, display: showValue(r, r.value) }); }
  return out;
}

// ================= Job Map (Leaflet + OpenStreetMap tiles; Nominatim geocoding, off by default) =================
// On with GEOCODE_ENABLED=1, or by default once GOOGLE_MAPS_API_KEY is set (Marcos 10/04: Google is the live
// geocoder); GEOCODE_ENABLED=0 still switches it off. Without a key it stays opt-in (Nominatim is a shared service).
export const geocodeEnabled = () => process.env.GEOCODE_ENABLED === '1' || (Boolean(String(process.env.GOOGLE_MAPS_API_KEY || '').trim()) && process.env.GEOCODE_ENABLED !== '0');
export const GEOCODE_RETRY_DAYS = 7;
export const GEOCODE_PER_VIEW = 5;
export const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
export const GOOGLE_GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json'; // 104
// 104: with GOOGLE_MAPS_API_KEY set, Google Geocoding answers (same return shape: { lat, lng } or null on no match;
// an HTTP error or a refusal such as REQUEST_DENIED / OVER_QUERY_LIMIT throws). Without it, Nominatim as before.
const googleKey = () => String(process.env.GOOGLE_MAPS_API_KEY || '').trim();
export const geocodeProvider = () => (googleKey() ? 'google' : 'nominatim');
// Google Geocoding list price per lookup (Geocoding API, $5.00 per 1,000 requests; Google's monthly free allowance is not
// subtracted here). Nominatim is free. The Map page shows this beside every view that geocodes.
export const GEOCODE_PRICE = { google: 0.005, nominatim: 0 };
export const geocodePrice = () => GEOCODE_PRICE[geocodeProvider()] ?? 0;
// Live check 10/12: a bare "104 Bolton Ave, Richmond" landed in England and "Monticello" in Corsica, because the
// geocoder got the free text with no country. Both providers are restricted to one country: GEOCODE_COUNTRY
// (ISO 3166-1 alpha-2), default US. 'any' lifts the restriction.
export const geocodeCountry = () => { const c = String(process.env.GEOCODE_COUNTRY || 'us').trim().toLowerCase(); return c === 'any' ? '' : (/^[a-z]{2}$/.test(c) ? c : 'us'); };
async function googleGeocode(address, fetcher) {
  const country = geocodeCountry();
  const params = { address, key: googleKey(), ...(country ? { region: country, components: `country:${country.toUpperCase()}` } : {}) };
  const res = await fetcher(`${GOOGLE_GEOCODE_URL}?${new URLSearchParams(params)}`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Google Geocoding answered ${res.status}`);
  const body = await res.json();
  if (body?.status === 'ZERO_RESULTS') return null;
  if (body?.status !== 'OK') throw new Error(`Google Geocoding answered ${body?.status || 'an unreadable reply'}`);
  const geo = Array.isArray(body.results) ? body.results[0]?.geometry : null;
  const broad = (body.results?.[0]?.types || []).some(t => ['country', 'administrative_area_level_1', 'administrative_area_level_2'].includes(t)); // the middle of a state or county: a miss for a roof
  const loc = geo?.location;
  const lat = Number(loc?.lat); const lng = Number(loc?.lng);
  if (!loc || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, precision: googlePrecision(geo.location_type), ...(broad ? { broad } : {}) };
}
// BQ-31 (r11-jobs): a pin dropped by hand or from the phone's location. Both blank = no pin; out of range = 400.
export function pinOf(input = {}) {
  const blank = v => v === undefined || v === null || String(v).trim() === '';
  // Roofr help center HC-06 (2026-10-31): the new-job form's Pin box takes "lat, lng" typed or pasted from a map app; the
  // lat/lng fields (Use my location) win when both are present. An address in the box is refused here, never geocoded.
  if (blank(input.lat) && blank(input.lng) && !blank(input.pin)) {
    const m = String(input.pin).trim().match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/);
    if (!m) fail(400, 'Pin needs a latitude and a longitude, like 37.75, -84.29');
    input = { ...input, lat: m[1], lng: m[2] };
  }
  if (blank(input.lat) && blank(input.lng)) return null;
  const lat = Number(input.lat); const lng = Number(input.lng);
  if (blank(input.lat) || blank(input.lng) || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) fail(400, 'Location needs a latitude (-90 to 90) and a longitude (-180 to 180)');
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
}
// Set (or clear) a job's pin by hand. The geocoder never moves a manual pin unless the address changes.
export async function setJobLocation(scope, input) {
  const source = sourceOf(input);
  const clear = input.clear !== undefined && boolOf(input.clear, 'Clear');
  const pin = clear ? null : pinOf(input);
  if (!clear && !pin) fail(400, 'Drop a pin, use your location, or type a latitude and longitude');
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    await db.run('UPDATE field_jobs SET lat=?, lng=?, geocode_precision=?, geocoded_at=NOW() WHERE id=?', [pin?.lat ?? null, pin?.lng ?? null, pin ? 'manual' : null, job.id]);
    await writeLog(db, scope, job.id, 'system', pin ? `Location set by hand: ${pin.lat}, ${pin.lng}` : 'Location cleared', { source });
    return { job_id: job.id, lat: pin?.lat ?? null, lng: pin?.lng ?? null, precision: pin ? 'manual' : null };
  });
}
// BUG-056 (r11-jobs): only a rooftop or an address-range answer is a pin. Google: location_type ROOFTOP or
// RANGE_INTERPOLATED (GEOMETRIC_CENTER / APPROXIMATE are a street, town or postcode centre). Nominatim (jsonv2): a house
// or building (place_rank 30, or category building / type house). Anything else is 'approximate': stored, never pinned.
export const PIN_PRECISIONS = ['rooftop', 'range', 'manual'];
export function googlePrecision(type) {
  return type === 'ROOFTOP' ? 'rooftop' : type === 'RANGE_INTERPOLATED' ? 'range' : 'approximate';
}
export function nominatimPrecision(hit) {
  if (!hit) return 'approximate';
  const cat = String(hit.category || hit.class || ''); const type = String(hit.type || ''); const rank = Number(hit.place_rank);
  if (cat === 'building' || ['house', 'building', 'apartments', 'detached', 'residential_building'].includes(type) || rank >= 30) return 'rooftop';
  return 'approximate';
}
// Nominatim's usage policy: at most one request per second, identified by a User-Agent, and cache results. One queue
// per process; answers (hits and misses) are kept in memory for a day per normalized address (500 at most), on top
// of the lat/lng/geocoded_at the job row keeps. Used only when no Google key is set.
let lastGeocodeAt = 0;
let chain = Promise.resolve();
export const NOMINATIM_CACHE_MS = 86400000;
const nominatimCache = new Map();
export const clearGeocodeCache = () => nominatimCache.clear();
export function geocodeAddress(address, { fetcher = globalThis.fetch, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  if (googleKey()) return googleGeocode(address, fetcher); // 104: Google has no 1 req/s policy, so no queue
  const ck = String(address || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const cached = nominatimCache.get(ck);
  if (cached && now() - cached.at < NOMINATIM_CACHE_MS) return Promise.resolve(cached.hit);
  const run = async () => {
    const wait = 1000 - (now() - lastGeocodeAt);
    if (wait > 0) await sleep(wait);
    lastGeocodeAt = now();
    const country = geocodeCountry();
    const url = `${NOMINATIM_URL}?${new URLSearchParams({ q: address, format: 'jsonv2', limit: '1', ...(country ? { countrycodes: country } : {}) })}`;
    const res = await fetcher(url, { headers: { 'User-Agent': process.env.GEOCODE_USER_AGENT || `RankHub/0.1 (${config.appUrl})`, Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Nominatim answered ${res.status}`);
    const rows = await res.json();
    const hit = Array.isArray(rows) ? rows[0] : null;
    const out = (!hit || !Number.isFinite(Number(hit.lat)) || !Number.isFinite(Number(hit.lon))) ? null
      : { lat: Math.round(Number(hit.lat) * 1e6) / 1e6, lng: Math.round(Number(hit.lon) * 1e6) / 1e6, precision: nominatimPrecision(hit), ...(Number(hit.place_rank) <= 12 ? { broad: true } : {}) }; // BUG-056; rank 12 and under is a county or wider
    if (nominatimCache.size >= 500) nominatimCache.delete(nominatimCache.keys().next().value);
    nominatimCache.set(ck, { at: now(), hit: out });
    return out;
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}
// Address boxes (new job, contact, public estimator): up to SUGGEST_LIMIT street addresses for the text typed so far. The same
// geocoder as geocodeAddress (Google when GOOGLE_MAPS_API_KEY is set, else Nominatim), the same 1 req/s Nominatim queue, and a
// one-day in-memory cache per normalized text (500 at most, misses included). Not enabled (geocodeEnabled() false): an empty
// list and no call. A provider error throws; the route answers it as "no suggestions" and the box keeps working as plain text.
const suggestCache = new Map();
export const clearSuggestCache = () => suggestCache.clear();
export async function suggestAddresses(text, { fetcher = globalThis.fetch, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  if (!geocodeEnabled() || !queryOk(text)) return [];
  const query = cleanQuery(text);
  const ck = `${geocodeProvider()}:${query.toLowerCase()}`;
  const cached = suggestCache.get(ck);
  if (cached && now() - cached.at < NOMINATIM_CACHE_MS) return cached.rows;
  const remember = (rows) => { if (suggestCache.size >= 500) suggestCache.delete(suggestCache.keys().next().value); suggestCache.set(ck, { at: now(), rows }); return rows; };
  const country = geocodeCountry();
  if (googleKey()) {
    const params = { address: query, key: googleKey(), ...(country ? { region: country, components: `country:${country.toUpperCase()}` } : {}) };
    const res = await fetcher(`${GOOGLE_GEOCODE_URL}?${new URLSearchParams(params)}`, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Google Geocoding answered ${res.status}`);
    const body = await res.json();
    if (body?.status === 'ZERO_RESULTS') return remember([]);
    if (body?.status !== 'OK') throw new Error(`Google Geocoding answered ${body?.status || 'an unreadable reply'}`);
    return remember(fromGoogle(body.results, SUGGEST_LIMIT));
  }
  const run = async () => {
    const wait = 1000 - (now() - lastGeocodeAt);
    if (wait > 0) await sleep(wait);
    lastGeocodeAt = now();
    const url = `${NOMINATIM_URL}?${new URLSearchParams({ q: query, format: 'jsonv2', addressdetails: '1', limit: String(SUGGEST_LIMIT), ...(country ? { countrycodes: country } : {}) })}`;
    const res = await fetcher(url, { headers: { 'User-Agent': process.env.GEOCODE_USER_AGENT || `RankHub/0.1 (${config.appUrl})`, Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Nominatim answered ${res.status}`);
    return fromNominatim(await res.json(), SUGGEST_LIMIT);
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return remember(await p);
}
// 104: geocode one job now (on create or address change, from store.js, only when geocodeEnabled()). Writes
// lat/lng/geocoded_at (a miss writes nulls and the stamp, so the map retries after GEOCODE_RETRY_DAYS) and logs a miss
// or an error on the job as field_log kind 'system'. Never throws. opts as geocodeAddress (fetcher, now, sleep).
export async function geocodeJob(scope, jobId, opts = {}) {
  // quiet: the measure page looks a job up on every open, so its misses stay out of the job log.
  const logLine = opts.quiet ? async () => {} : writeLog;
  try {
    const job = await one(`SELECT id, job_code, address FROM field_jobs WHERE id=? AND ${SCOPE}`, [Number(jobId), ...scopeArgs(scope)]);
    if (!job) return { ok: false, reason: 'not_found' };
    if (!job.address) return { ok: false, reason: 'no_address', job_id: job.id };
    let hit; let error = null;
    try { hit = await geocodeAddress(job.address, opts); } catch (e) { error = e.message; }
    if (error) {
      await logLine(reader, scope, job.id, 'system', `Geocoding failed for this address: ${error}`, { source: 'app' });
      return { ok: false, reason: 'error', error, job_id: job.id };
    }
    // BUG-056: an approximate answer (street / town / postcode centre) is recorded but not pinned.
    const precise = hit && PIN_PRECISIONS.includes(hit.precision || 'rooftop');
    await q('UPDATE field_jobs SET lat=?, lng=?, geocoded_at=NOW(), geocode_precision=? WHERE id=? AND workspace_id=? AND project_id=?', [precise ? hit.lat : null, precise ? hit.lng : null, hit ? (hit.precision || 'rooftop') : null, job.id, ...scopeArgs(scope)]);
    if (!hit) {
      await logLine(reader, scope, job.id, 'system', `Geocoding found no match for this address (${geocodeProvider()})`, { source: 'app' });
      return { ok: false, reason: 'no_match', job_id: job.id };
    }
    if (!precise) {
      await logLine(reader, scope, job.id, 'system', `Geocoding found only an approximate location for this address (${geocodeProvider()}); no pin was placed. Check the address, or drop the pin by hand on the job.`, { source: 'app' });
      return { ok: false, reason: 'approximate', job_id: job.id, ...(hit.broad ? {} : { near: { lat: hit.lat, lng: hit.lng } }) }; // near: for the measure map to open on; never a pin
    }
    return { ok: true, lat: hit.lat, lng: hit.lng, provider: geocodeProvider(), job_id: job.id };
  } catch (e) {
    return { ok: false, reason: 'error', error: String(e.message || e) };
  }
}
const reader = { all: q, get: one, run: q }; // writeLog takes a db handle; outside a transaction the pool is one
export const needsGeocode = (j, now = Date.now()) => Boolean(j.address) && j.lat == null && (!j.geocoded_at || now - new Date(j.geocoded_at).getTime() > GEOCODE_RETRY_DAYS * 86400000);
// Geocode up to opts.limit jobs that have an address and no lat/lng (misses are retried after GEOCODE_RETRY_DAYS),
// writing the result back to field_jobs. A network error stops this pass and is reported, never thrown.
export async function geocodePending(scope, jobs, opts = {}) {
  const enabled = opts.enabled ?? geocodeEnabled();
  const pending = jobs.filter(j => needsGeocode(j));
  const out = { enabled, attempted: 0, found: 0, pending: pending.length, errors: [] };
  if (!enabled) return out;
  for (const j of pending.slice(0, opts.limit ?? GEOCODE_PER_VIEW)) {
    let hit;
    try { hit = await geocodeAddress(j.address, opts); } catch (e) { out.errors.push(`${j.job_code}: ${e.message}`); break; }
    out.attempted++;
    // BUG-056 on the map path too (live check 10/12): only a rooftop or range answer becomes a pin; a town or street
    // centre is recorded as 'approximate' with no lat/lng, exactly as geocodeJob does.
    const precise = hit && PIN_PRECISIONS.includes(hit.precision || 'rooftop');
    await q('UPDATE field_jobs SET lat=?, lng=?, geocoded_at=NOW(), geocode_precision=? WHERE id=? AND workspace_id=? AND project_id=?', [precise ? hit.lat : null, precise ? hit.lng : null, hit ? (hit.precision || 'rooftop') : null, j.id, ...scopeArgs(scope)]);
    j.geocoded_at = new Date();
    if (precise) { j.lat = hit.lat; j.lng = hit.lng; out.found++; } else if (hit) out.approximate = (out.approximate || 0) + 1;
  }
  out.pending = jobs.filter(j => needsGeocode(j)).length;
  return out;
}
export async function mapData(scope, opts = {}) {
  const jobs = opts.jobs || await listJobs(scope, {});
  const geocoding = await geocodePending(scope, jobs, opts);
  const pins = jobs.filter(j => j.lat != null && j.lng != null).map(j => ({ id: j.id, job_code: j.job_code, customer_name: j.customer_name || '', status: j.status, address: j.address, price_cents: j.price_cents == null ? null : Number(j.price_cents), lat: Number(j.lat), lng: Number(j.lng), starred: Number(j.starred || 0) }));
  return {
    pins, jobs: jobs.length, no_address: jobs.filter(j => !j.address).length,
    unlocated: jobs.filter(j => j.address && j.lat == null).length, geocoding,
  };
}

// ================= Job Timeline =================
// field_log rows (newest first, as readJob returns them) grouped by Eastern day for the Timeline tab.
export function timelineOf(log) {
  const days = new Map();
  for (const l of log) {
    const et = l.when_et || businessTime(l.created_at);
    const date = et.slice(0, 10);
    if (!days.has(date)) days.set(date, { date, label: new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }), entries: [] });
    days.get(date).entries.push({ id: l.id, time: et.slice(11), kind: l.kind, said: l.said, next_action: l.next_action || '', source: l.source });
  }
  return [...days.values()];
}

// ================= Page helpers =================
// Board: labels, groups, templates and card extras in one call, plus the label / starred / group filters.
export async function boardOrg(scope, jobs, input = {}) {
  const [labels, labelsBy, cardValues, templates] = await Promise.all([listLabels(scope), labelsByJob(scope), cardValuesByJob(scope), listJobTemplates(scope)]);
  const groups = await listGroups(scope, { jobs, labelsBy });
  const filters = { label: input.label ? idOf(input.label, 'Label') : null, starred: boolOf(input.starred ?? 0, 'Starred'), group: input.group ? idOf(input.group, 'Group') : null, no_address: boolOf(input.no_address ?? 0, 'No address') };
  let filtered = jobs;
  if (filters.label) filtered = filtered.filter(j => (labelsBy[j.id] || []).some(l => Number(l.id) === filters.label));
  if (filters.starred) filtered = filtered.filter(j => Number(j.starred));
  if (filters.no_address) filtered = filtered.filter(j => !j.address);
  // r13-field: ?work_type= (Roofr #7), exact name; '(none)' = jobs with no work type
  filters.work_type = String(input.work_type ?? '').trim().slice(0, 80);
  if (filters.work_type) filtered = filtered.filter(j => (filters.work_type === '(none)' ? !j.work_type : String(j.work_type || '') === filters.work_type));
  if (filters.group) {
    const g = groups.find(x => Number(x.id) === filters.group);
    if (!g) fail(404, 'Group not found');
    const ids = new Set((await groupJobs(scope, g.id, { jobs, labelsBy })).jobs.map(j => Number(j.id)));
    filtered = filtered.filter(j => ids.has(Number(j.id)));
  }
  return { jobs: filtered, labels, labels_by_job: labelsBy, card_values: cardValues, groups, templates, filters, starred_count: jobs.filter(j => Number(j.starred)).length, no_address_count: jobs.filter(j => !j.address).length };
}
// Job page: this job's labels, every label, custom field values, groups, merge candidates and what was merged into it.
export async function jobOrg(scope, job) {
  const visible = await jobFilterSql(scope, 'j.id');
  const [labels, allLabels, custom, mergedFrom, candidates] = await Promise.all([
    labelsOfJob(q, scope, job.id), listLabels(scope), customValuesForJob(scope, job.id),
    q(`SELECT id, job_code FROM field_jobs WHERE merged_into_id=? AND ${SCOPE} ORDER BY id`, [job.id, ...scopeArgs(scope)]),
    q(`SELECT j.id, j.job_code, j.status, j.address, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
       WHERE ${scoped('j')} AND j.id<>? AND j.contact_id=? AND j.deleted_at IS NULL AND j.archived_at IS NULL${visible.sql} ORDER BY j.updated_at DESC, j.id DESC LIMIT 200`, [...scopeArgs(scope), job.id, job.contact_id, ...visible.args]),
  ]);
  const groups = await groupsForJob(scope, job, labels.map(l => l.id));
  let mergedInto = null;
  if (job.merged_into_id) mergedInto = await one(`SELECT id, job_code FROM field_jobs WHERE id=? AND ${SCOPE}`, [job.merged_into_id, ...scopeArgs(scope)]);
  return { labels, all_labels: allLabels, custom, groups, merged_from: mergedFrom, merged_into: mergedInto, merge_candidates: candidates, manual_groups: (await listGroups(scope)).filter(g => g.kind === 'manual') };
}

// ---- r13-field (round 13, track 4, migration 137) ----
// Work types (Roofr #7), the job cover photo (JN #17), the subcontractor on a job (JN #15) and Job ID templates (JN #18).
// None of these columns is in the Roofing Books sheet, so nothing here queues a sheet sync, and a change here does not
// bump the job's revision (the Overview form does not carry them, so an open Overview stays saveable).
export const WORK_TYPE_MAX = 60;
// The work_type comparison crosses two tables (field_jobs 079, field_work_types 137). An explicit COLLATE keeps it
// working even when the two tables sort with different collations (MariaDB 11.8 made 137 utf8mb4_uca1400_ai_ci;
// migration 142 aligns it, but skips a table whose conversion would hit a duplicate key).
export async function listWorkTypes(scope, { archived = false } = {}) {
  const rows = await q(`SELECT w.*, (SELECT COUNT(*) FROM field_jobs j WHERE j.workspace_id=w.workspace_id AND j.project_id=w.project_id AND j.work_type=w.name COLLATE utf8mb4_unicode_ci) AS used
    FROM field_work_types w WHERE ${scoped('w')} AND w.archived_at ${archived ? 'IS NOT NULL' : 'IS NULL'} ORDER BY w.position, w.name LIMIT ${WORK_TYPE_MAX}`, scopeArgs(scope));
  return rows.map(r => ({ id: Number(r.id), name: r.name, position: Number(r.position), used: Number(r.used), archived: !!r.archived_at }));
}
export async function createWorkType(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Work type' });
  return tx(async db => {
    const same = await db.get(`SELECT id, archived_at FROM field_work_types WHERE ${SCOPE} AND LOWER(name)=LOWER(?) FOR UPDATE`, [...scopeArgs(scope), name]);
    if (same && !same.archived_at) fail(409, `Work type "${name}" already exists`);
    if (same) { await db.run('UPDATE field_work_types SET archived_at=NULL WHERE id=?', [same.id]); return { id: Number(same.id), name, restored: true }; }
    const { n } = await db.get(`SELECT COUNT(*) AS n FROM field_work_types WHERE ${SCOPE} AND archived_at IS NULL`, scopeArgs(scope));
    if (Number(n) >= WORK_TYPE_MAX) fail(400, `At most ${WORK_TYPE_MAX} work types`);
    const { p } = await db.get(`SELECT COALESCE(MAX(position), 0) AS p FROM field_work_types WHERE ${SCOPE}`, scopeArgs(scope));
    const r = await db.run('INSERT INTO field_work_types (workspace_id, project_id, name, position) VALUES (?,?,?,?)', [...scopeArgs(scope), name, Number(p) + 1]);
    await activity(db, scope, 'field.work_type.created', r.insertId, name);
    return { id: r.insertId, name };
  });
}
// Archiving keeps the value on jobs that already carry it (the board filter and reports still show it).
export async function archiveWorkType(scope, input) {
  return tx(async db => {
    const w = await db.get(`SELECT * FROM field_work_types WHERE id=? AND ${SCOPE} FOR UPDATE`, [idOf(input.work_type_id, 'Work type'), ...scopeArgs(scope)]);
    if (!w) fail(404, 'Work type not found');
    await db.run(`UPDATE field_work_types SET archived_at=${input.restore ? 'NULL' : 'NOW(3)'} WHERE id=?`, [w.id]);
    await activity(db, scope, input.restore ? 'field.work_type.restored' : 'field.work_type.archived', w.id, w.name);
    return { id: Number(w.id), archived: !input.restore };
  });
}
// Subcontractors a job can name: crew members of kind 'sub' in this project (the work-order subcontractors).
export async function listSubcontractors(scope) {
  const rows = await q(`SELECT m.id, m.name, m.company, c.name AS crew_name FROM field_crew_members m JOIN field_crews c ON c.id=m.crew_id
    WHERE m.workspace_id=? AND m.project_id=? AND m.kind='sub' ORDER BY m.name, m.id LIMIT 300`, scopeArgs(scope));
  return rows.map(r => ({ id: Number(r.id), name: r.name, company: r.company || '', crew_name: r.crew_name || '', label: `${r.name}${r.company ? ` (${r.company})` : ''}` }));
}
// Cover, work type, subcontractor: any of the three keys present in input changes ('' clears). jobs.edit (tool guard).
export async function setJobMeta(scope, input) {
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const sets = []; const args = []; const said = [];
    if (input.cover_photo_id !== undefined) {
      let id = null;
      if (String(input.cover_photo_id).trim() !== '') {
        const ph = await db.get('SELECT id FROM field_photos WHERE id=? AND workspace_id=? AND project_id=? AND job_id=? AND deleted_at IS NULL', [idOf(input.cover_photo_id, 'Photo'), ...scopeArgs(scope), job.id]);
        if (!ph) fail(404, 'That photo is not on this job');
        id = Number(ph.id);
      }
      if (Number(job.cover_photo_id || 0) !== Number(id || 0)) { sets.push('cover_photo_id=?'); args.push(id); said.push(id ? `Cover photo set (photo ${id})` : 'Cover photo removed'); }
    }
    if (input.work_type !== undefined) {
      let wt = String(input.work_type ?? '').trim();
      if (wt) {
        const row = await db.get(`SELECT name FROM field_work_types WHERE ${SCOPE} AND archived_at IS NULL AND LOWER(name)=LOWER(?)`, [...scopeArgs(scope), wt]);
        if (!row) fail(400, `Work type "${wt.slice(0, 80)}" is not on this project's list (add it on Organize)`);
        wt = row.name;
      }
      if ((job.work_type || '') !== wt) { sets.push('work_type=?'); args.push(wt); said.push(`Work type: ${job.work_type || '(blank)'} → ${wt || '(blank)'}`); }
    }
    if (input.subcontractor_member_id !== undefined) {
      let id = null; let name = '';
      if (String(input.subcontractor_member_id).trim() !== '') {
        const m = await db.get("SELECT id, name, company FROM field_crew_members WHERE id=? AND workspace_id=? AND project_id=? AND kind='sub'", [idOf(input.subcontractor_member_id, 'Subcontractor'), ...scopeArgs(scope)]);
        if (!m) fail(404, 'Subcontractor not found (add them to a crew as a subcontractor on Work Orders)');
        id = Number(m.id); name = `${m.name}${m.company ? ` (${m.company})` : ''}`;
      }
      if (Number(job.subcontractor_member_id || 0) !== Number(id || 0)) { sets.push('subcontractor_member_id=?'); args.push(id); said.push(id ? `Subcontractor: ${name}` : 'Subcontractor removed'); await (await import('./job-people.js')).setPrimarySubcontractor(db, scope, job, id, name); } // R5a: the list follows; other subcontractors stay
    }
    if (!sets.length) return { job_id: Number(job.id), changed: 0 };
    await db.run(`UPDATE field_jobs SET ${sets.join(', ')} WHERE id=?`, [...args, job.id]);
    await writeLog(db, scope, job.id, 'update_job', said.join('; '), { source: sourceOf(input) });
    return { job_id: Number(job.id), changed: sets.length };
  });
}
const thumbUrl = (projectId, photoId) => `/api/v1/field/photos/${photoId}/thumb?project=${projectId}`;
// job_id -> { photo_id, thumb_url } for the given jobs whose cover photo is still on the job and not trashed.
export async function coversByJob(scope, jobIds) {
  const ids = [...new Set((jobIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) return {};
  const rows = await q(`SELECT j.id AS job_id, p.id AS photo_id FROM field_jobs j JOIN field_photos p ON p.id=j.cover_photo_id AND p.job_id=j.id AND p.deleted_at IS NULL
    WHERE ${scoped('j')} AND j.id IN (${ids.map(() => '?').join(',')})`, [...scopeArgs(scope), ...ids]);
  return Object.fromEntries(rows.map(r => [Number(r.job_id), { photo_id: Number(r.photo_id), thumb_url: thumbUrl(scope.projectId, r.photo_id) }]));
}
// The job header's cover / work type / subcontractor block plus the choices for its form.
export async function jobMeta(scope, job) {
  const [covers, workTypes, subs, photos] = await Promise.all([
    coversByJob(scope, [job.id]), listWorkTypes(scope), listSubcontractors(scope),
    q('SELECT id, caption, stage FROM field_photos WHERE workspace_id=? AND project_id=? AND job_id=? AND deleted_at IS NULL ORDER BY id DESC LIMIT 60', [...scopeArgs(scope), job.id]),
  ]);
  const sub = job.subcontractor_member_id ? subs.find(s => s.id === Number(job.subcontractor_member_id)) || null : null;
  return {
    cover: covers[Number(job.id)] || null, work_type: job.work_type || '', subcontractor: sub, work_types: workTypes.map(w => w.name), subcontractors: subs,
    photos: photos.map(p => ({ id: Number(p.id), caption: p.caption || '', stage: p.stage || '', thumb_url: thumbUrl(scope.projectId, p.id) })),
  };
}

// ---- Job ID templates (JN #18) ----
// Tokens: {YY} {YYYY} (Eastern year), {SEQ} or {SEQ:n} (the next number, zero-padded to n digits, 1-6), {INITIALS}
// (the customer's initials, up to 3 letters), {LAST} (the customer's last name, like the built-in IDs). A pattern must
// hold one {SEQ}. With a year token the number restarts each year (the same per-year sequence the built-in 26-92-Smith
// IDs use, so a typed or imported ID still pushes it past its number); without one it runs on forever. Only NEW jobs
// made in the app (board, template, chat, a won deal) use it: imported and sheet-synced Job IDs are kept as written and
// existing IDs never change. A generated ID that already exists is refused (409), never reused or overwritten.
export const ID_TOKENS = ['YY', 'YYYY', 'SEQ', 'INITIALS', 'LAST'];
const TOKEN_RE = /\{([A-Z]+)(?::(\d))?\}/g;
export function idPatternOf(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (s.length > 60) fail(400, 'A Job ID pattern is at most 60 characters');
  let seq = 0;
  const literal = s.replace(TOKEN_RE, (m, tok, w) => {
    if (!ID_TOKENS.includes(tok)) fail(400, `Unknown token {${tok}}; use ${ID_TOKENS.map(t => `{${t}}`).join(' ')}`);
    if (w !== undefined && tok !== 'SEQ') fail(400, 'Only {SEQ} takes a width, like {SEQ:4}');
    if (tok === 'SEQ') { seq++; if (w !== undefined && (Number(w) < 1 || Number(w) > 6)) fail(400, '{SEQ:n} width must be 1 to 6'); }
    return '';
  });
  if (seq !== 1) fail(400, 'A Job ID pattern needs exactly one {SEQ} so every ID is different');
  if (/[{}]/.test(literal)) fail(400, 'Write tokens like {YY} or {SEQ:3}');
  if (!/^[A-Za-z0-9 ._#/-]*$/.test(literal)) fail(400, 'Between tokens use letters, digits, spaces and - _ . # / only');
  return s;
}
const stripMarks = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
export function initialsOf(name) {
  const words = stripMarks(name).split(/\s+/).map(w => w.replace(/[^A-Za-z]/g, '')).filter(Boolean);
  return (words.map(w => w[0].toUpperCase()).join('').slice(0, 3)) || 'X';
}
export function lastOf(name) {
  const clean = String(name || '').trim().replace(/,?\s*(jr|sr|ii|iii|iv|v)\.?\s*$/i, '').trim();
  const words = clean.split(/\s+/).filter(Boolean);
  const last = stripMarks(words[words.length - 1] || '').replace(/[^A-Za-z0-9]/g, '');
  return last ? last[0].toUpperCase() + last.slice(1) : 'Job';
}
export function renderJobId(pattern, { yy, n, name = '' }) {
  const out = String(pattern).replace(TOKEN_RE, (m, tok, w) => {
    if (tok === 'YY') return String(yy).padStart(2, '0');
    if (tok === 'YYYY') return String(2000 + Number(yy));
    if (tok === 'SEQ') return String(n).padStart(Number(w || 1), '0');
    if (tok === 'INITIALS') return initialsOf(name);
    if (tok === 'LAST') return lastOf(name);
    return m;
  }).trim();
  if (out.length > 40) fail(400, 'That pattern makes a Job ID over 40 characters');
  return out;
}
const yearly = pattern => /\{YYYY?\}/.test(pattern);
export async function getJobIdTemplate(scope) {
  const row = await one('SELECT pattern, updated_at FROM field_job_id_templates WHERE workspace_id=? AND project_id=?', scopeArgs(scope));
  return row ? { pattern: row.pattern, updated_at: row.updated_at } : null;
}
// The next ID the pattern would give a customer called `name`, without using the number.
export async function previewJobId(scope, pattern, name = 'Pat Example') {
  const p = idPatternOf(pattern);
  if (!p) return null;
  const { yy } = businessDay();
  const key = yearly(p) ? Number(yy) : 0;
  const row = await one('SELECT last_n FROM field_job_seq WHERE project_id=? AND yy=?', [scope.projectId, key]);
  return renderJobId(p, { yy, n: Number(row?.last_n || 0) + 1, name });
}
// admin (tool guard). Blank pattern = back to the built-in 26-92-Smith IDs.
export async function saveJobIdTemplate(scope, input) {
  const pattern = idPatternOf(input.pattern);
  return tx(async db => {
    const before = await db.get('SELECT pattern FROM field_job_id_templates WHERE workspace_id=? AND project_id=? FOR UPDATE', scopeArgs(scope));
    if (!pattern) {
      if (before) await db.run('DELETE FROM field_job_id_templates WHERE workspace_id=? AND project_id=?', scopeArgs(scope));
    } else {
      await db.run('INSERT INTO field_job_id_templates (workspace_id, project_id, pattern, updated_by) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE pattern=VALUES(pattern), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)', [...scopeArgs(scope), pattern, scope.userId ?? null]);
    }
    if ((before?.pattern || '') !== pattern) await activity(db, scope, 'field.job_id_template.saved', null, pattern || '(built-in)');
    return { pattern, previous: before?.pattern || '' };
  });
}
// Called by store.allocateCode inside the job's transaction. null = no template (the built-in allocator runs).
export async function templatedJobCode(db, scope, name) {
  const t = await db.get('SELECT pattern FROM field_job_id_templates WHERE workspace_id=? AND project_id=?', scopeArgs(scope));
  if (!t || !t.pattern) return null;
  const { yy } = businessDay();
  const key = yearly(t.pattern) ? Number(yy) : 0;
  await db.run('INSERT INTO field_job_seq (project_id, yy, last_n) VALUES (?,?,1) ON DUPLICATE KEY UPDATE last_n = last_n + 1', [scope.projectId, key]);
  const { last_n: n } = await db.get('SELECT last_n FROM field_job_seq WHERE project_id=? AND yy=?', [scope.projectId, key]);
  const code = renderJobId(t.pattern, { yy, n: Number(n), name });
  if (await db.get('SELECT id FROM field_jobs WHERE project_id=? AND job_code=?', [scope.projectId, code])) fail(409, `Job ID ${code} already exists. Change the Job ID pattern on Organize so new IDs do not collide.`);
  return code;
}
// ---- end r13-field ----
