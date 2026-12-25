// src/field/maintenance.js
// Facility Maintenance Pack (migrations 590 & 591): preventive-maintenance program engine.
// Bridges the Beattyville 33-card SF1-SF7 pilot catalog + 21 safety library docs + 11 backlog jobs
// (src/facility/beattyville-pilot-pack.js & beattyville-estimates-and-forms.js) with DB persistence:
//   1. Rules + Spawner: 33 task cards -> job templates + checklists (DC-82/DC-85 safety gates, DC-96 survey
//      notices, and mandatory card-only closing step) + recurring due-month rules.
//   2. Report-issue (strict card-only escalation): volunteers perform ONLY the card as written; anything else
//      becomes a NEW Needs Bid job linked via field_jobs.reported_from_job_id, photos carried as evidence,
//      routed to the Maintenance Coordinator (owner fallback).
//   3. Two-key public Maintenance Log (/facility/<slug> & <slug>.verticalagent.app): Elder Key (open, current,
//      history, inventory, bid amounts) vs Volunteer Key (own jobs/cards only, zero money/inventory/history).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { writeLog, createJob, listStatuses, listJobChecklists } from './store.js';
import { createJobFromTemplate, createJobTemplate } from './jobs-org.js';
import { requireJobAccess } from './job-access.js';
import { registerJob, enqueue } from '../jobs.js';
import {
  BEATTYVILLE_FACILITY,
  BEATTYVILLE_TASK_CARDS_33,
  SAFETY_LIBRARY_21,
  CARD_SAFETY_GATES,
  CARD_ONLY_RULE,
  buildYearlyScheduleGrid,
} from '../facility/beattyville-pilot-pack.js';
import {
  BEATTYVILLE_BACKLOG_JOBS,
  SUPPORT_DOCUMENT_TEMPLATES,
  computeBacklogTotals,
} from '../facility/beattyville-estimates-and-forms.js';

const SCOPE = 'workspace_id=? AND project_id=?';
const scopeArgs = (scope) => [scope.workspaceId, scope.projectId];
const KINDS = 'maintenance';

// ================= frequency / due maths (pure) =================
export const FREQUENCIES = {
  monthly: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  quarterly: [1, 4, 7, 10],
  semiannual: [1, 7],
  yearly: [1],
};
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function frequencyKeyOf(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s.includes('month')) return 'monthly';
  if (s.includes('quarter')) return 'quarterly';
  if (s.includes('semi') || s.includes('6 month')) return 'semiannual';
  return 'yearly';
}

export function dueMonthsOf(rule) {
  let months = rule?.due_months;
  if (typeof months === 'string') { try { months = JSON.parse(months); } catch { months = null; } }
  if (Array.isArray(months) && months.length) return [...new Set(months.map(Number).filter(m => m >= 1 && m <= 12))].sort((a, b) => a - b);
  return FREQUENCIES[rule?.frequency] || FREQUENCIES.yearly;
}
export function periodKeyOf(ym) { return `${ym.year}-${String(ym.month).padStart(2, '0')}`; }
export function periodLabelOf(ym, frequency) {
  if (frequency === 'quarterly') return `Q${Math.floor((ym.month - 1) / 3) + 1} ${ym.year}`;
  return `${MONTH_NAMES[ym.month - 1]} ${ym.year}`;
}
export function isRuleDue(rule, ym) {
  if (!rule || Number(rule.active) === 0) return false;
  if (!dueMonthsOf(rule).includes(ym.month)) return false;
  return rule.last_generated_period !== periodKeyOf(ym);
}
export function easternYearMonth(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric' }).formatToParts(now);
  const get = (t) => Number(parts.find(p => p.type === t).value);
  return { year: get('year'), month: get('month') };
}

// ================= rules & 33-card program seeder =================
const shapeRule = (r) => (r ? { ...r, due_months: dueMonthsOf(r), active: Number(r.active) } : r);
export async function listRules(scope) {
  const rows = await q(`SELECT * FROM field_maintenance_rules WHERE ${SCOPE} ORDER BY sf_code, title, id`, scopeArgs(scope)).catch(() => []);
  return rows.map(shapeRule);
}
export async function saveRule(scope, input) {
  const templateId = idOf(input.job_template_id, 'Job template');
  const tpl = await one('SELECT id, name FROM field_job_templates WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [templateId, scope.workspaceId, scope.projectId]);
  if (!tpl) fail(404, 'Job template not found');
  const frequency = FREQUENCIES[input.frequency] ? input.frequency : 'yearly';
  let months = Array.isArray(input.due_months) ? [...new Set(input.due_months.map(Number).filter(m => m >= 1 && m <= 12))].sort((a, b) => a - b) : [];
  if (!months.length) months = FREQUENCIES[frequency];
  const fields = {
    job_template_id: templateId,
    sf_code: str(input.sf_code, { max: 12, label: 'SF code' }) || '',
    title: str(input.title, { max: 160, label: 'Title' }) || tpl.name,
    frequency,
    due_months: JSON.stringify(months),
    assignee_user_id: input.assignee_user_id ? idOf(input.assignee_user_id, 'Volunteer') : null,
    assignee_name: str(input.assignee_name, { max: 120, label: 'Volunteer name' }) || '',
    contact_id: input.contact_id ? idOf(input.contact_id, 'Contact') : null,
    active: input.active === undefined ? 1 : (input.active ? 1 : 0),
  };
  // PM Facility Links (migration 895, additive + optional): property scoping and real due dates.
  // Callers that do not pass these fields (the Beattyville lane) see no change at all.
  if (input.property_id !== undefined) fields.property_id = input.property_id ? idOf(input.property_id, 'Property') : 0;
  if (input.next_due_on !== undefined) fields.next_due_on = input.next_due_on || null;
  if (input.reminder_lead_days !== undefined) fields.reminder_lead_days = Math.min(60, Math.max(0, Number(input.reminder_lead_days) || 0));
  if (fields.assignee_user_id) {
    const member = await one('SELECT id, name FROM users WHERE id=? AND workspace_id=?', [fields.assignee_user_id, scope.workspaceId]);
    if (!member) fail(404, 'Volunteer not found in this workspace');
    if (!fields.assignee_name && member.name) fields.assignee_name = member.name;
  }
  return tx(async db => {
    if (input.rule_id) {
      const row = await db.get(`SELECT id FROM field_maintenance_rules WHERE id=? AND ${SCOPE} FOR UPDATE`, [idOf(input.rule_id, 'Rule'), ...scopeArgs(scope)]);
      if (!row) fail(404, 'Rule not found');
      await db.run(`UPDATE field_maintenance_rules SET ${Object.keys(fields).map(k => `${k}=?`).join(', ')} WHERE id=? AND ${SCOPE}`, [...Object.values(fields), row.id, ...scopeArgs(scope)]);
      await activity(db, scope, 'field.maintenance_rule.updated', row.id, fields.title);
      return { id: row.id, ...fields, due_months: months };
    }
    const r = await db.run('INSERT INTO field_maintenance_rules (workspace_id, project_id, job_template_id, sf_code, title, frequency, due_months, assignee_user_id, assignee_name, contact_id, active, property_id, next_due_on, reminder_lead_days) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, fields.job_template_id, fields.sf_code, fields.title, fields.frequency, fields.due_months, fields.assignee_user_id, fields.assignee_name, fields.contact_id, fields.active, fields.property_id ?? 0, fields.next_due_on ?? null, fields.reminder_lead_days ?? 7]);
    await activity(db, scope, 'field.maintenance_rule.created', r.insertId, fields.title);
    return { id: r.insertId, ...fields, due_months: months };
  });
}
export async function deleteRule(scope, input) {
  return tx(async db => {
    const row = await db.get(`SELECT id, title FROM field_maintenance_rules WHERE id=? AND ${SCOPE} FOR UPDATE`, [idOf(input.rule_id, 'Rule'), ...scopeArgs(scope)]);
    if (!row) fail(404, 'Rule not found');
    await db.run(`DELETE FROM field_maintenance_rules WHERE id=? AND ${SCOPE}`, [row.id, ...scopeArgs(scope)]);
    await activity(db, scope, 'field.maintenance_rule.deleted', row.id, row.title);
    return { id: row.id, deleted: true };
  });
}

// Idempotent 33-card Beattyville program seeder: creates missing job templates + rules for SF1-SF7.
export async function seedFacilityProgramCards(scope, cards = BEATTYVILLE_TASK_CARDS_33) {
  const existingRules = await listRules(scope);
  const byCode = new Set(existingRules.map(r => String(r.sf_code || '').trim().toUpperCase()));
  const members = await q('SELECT id, name FROM users WHERE workspace_id=?', [scope.workspaceId]).catch(() => []);
  const memberByName = new Map(members.map(m => [String(m.name || '').trim().toLowerCase(), m.id]));
  let seeded = 0;
  for (const card of cards) {
    const code = String(card.card_code || '').trim().toUpperCase();
    if (!code || byCode.has(code)) continue;
    const title = `${card.sf_group} - ${card.task_name}`;
    const desc = [
      `TASK CARD — ${card.sf_group} · ${card.task_name}`,
      `Facility: ${BEATTYVILLE_FACILITY.name}, ${BEATTYVILLE_FACILITY.address}`,
      `Assigned to: ${card.assigned_volunteer || '(unassigned — name needed)'} · Frequency: ${card.frequency || 'Per schedule'}`,
      '',
      'BEFORE YOU START (MANDATORY SAFETY GATES):',
      ...CARD_SAFETY_GATES.map(g => `  [ ] ${g}`),
      '',
      'CARD-ONLY EXECUTION RULE:',
      `  ${CARD_ONLY_RULE}`,
    ].join('\n');
    const tpl = await createJobTemplate(scope, { name: title.slice(0, 120), description: desc });
    const freqKey = frequencyKeyOf(card.frequency);
    const volName = card.assigned_volunteer || '';
    const volUserId = volName ? (memberByName.get(volName.trim().toLowerCase()) || null) : null;
    await saveRule(scope, {
      job_template_id: tpl.id,
      sf_code: code,
      title: title.slice(0, 160),
      frequency: freqKey,
      due_months: Array.isArray(card.due_months) && card.due_months.length ? card.due_months : FREQUENCIES[freqKey],
      assignee_user_id: volUserId,
      assignee_name: volName,
      active: 1,
    });
    byCode.add(code);
    seeded++;
  }
  return { seeded, total: cards.length };
}

// ================= spawner =================
export async function spawnRule(scope, rule, ym) {
  const project = await one('SELECT name FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const input = { template_id: rule.job_template_id };
  if (rule.contact_id) input.contact_id = rule.contact_id;
  else input.customer_name = project?.name || rule.title;
  const job = await createJobFromTemplate(scope, input);
  const jobName = `${rule.title} — ${periodLabelOf(ym, rule.frequency)}`.slice(0, 160);
  await q('UPDATE field_jobs SET job_name=? WHERE id=? AND workspace_id=?', [jobName, job.id, scope.workspaceId]);
  if (rule.assignee_user_id) {
    await q('INSERT IGNORE INTO field_job_assignments (workspace_id, job_id, user_id) VALUES (?,?,?)', [scope.workspaceId, job.id, rule.assignee_user_id]);
  }
  await q(`UPDATE field_maintenance_rules SET last_generated_period=?, last_generated_at=NOW(3), last_job_id=? WHERE id=? AND ${SCOPE}`, [periodKeyOf(ym), job.id, rule.id, ...scopeArgs(scope)]);
  return { job_id: job.id, job_code: job.job_code, job_name: jobName };
}
export async function spawnDueRules({ ym = easternYearMonth(), log = () => {} } = {}) {
  const rules = await q('SELECT * FROM field_maintenance_rules WHERE active=1 AND workspace_id IS NOT NULL AND project_id IS NOT NULL ORDER BY workspace_id, project_id, id');
  let spawned = 0;
  for (const rule of rules) {
    if (!isRuleDue(rule, ym)) continue;
    const scope = { workspaceId: rule.workspace_id, projectId: rule.project_id, userId: null };
    try { const r = await spawnRule(scope, shapeRule(rule), ym); spawned++; log('info', `facility maintenance: spawned ${r.job_code} from rule ${rule.id} (${rule.title})`); }
    catch (e) { log('warn', `facility maintenance: rule ${rule.id} failed: ${e.message}`); }
  }
  return spawned;
}
export const SPAWN_JOB = 'field/facility-maintenance-spawn';
export async function ensureFacilityMaintenanceJobs() {
  const rows = await q('SELECT id FROM field_maintenance_rules WHERE active=1 AND workspace_id IS NOT NULL AND project_id IS NOT NULL LIMIT 1').catch(() => []);
  if (!rows.length) return 0;
  await enqueue(SPAWN_JOB, { key: 'facility-maintenance-spawn' }, { dedupe: true }).catch(() => null);
  return 1;
}
registerJob(SPAWN_JOB, async (job, { log = () => {} } = {}) => ({ done: true, result: { spawned: await spawnDueRules({ log }) } }));

// ================= coordinator =================
export async function coordinatorFor(workspaceId, exec = q) {
  const byRole = await exec(`SELECT u.id FROM field_user_roles ur JOIN field_roles r ON r.id=ur.role_id AND r.workspace_id=ur.workspace_id
    JOIN users u ON u.id=ur.user_id WHERE ur.workspace_id=? AND r.name='Maintenance Coordinator' ORDER BY u.id LIMIT 1`, [workspaceId]).catch(() => []);
  if (byRole.length) return byRole[0].id;
  const owner = await exec("SELECT id FROM users WHERE workspace_id=? AND role='owner' ORDER BY id LIMIT 1", [workspaceId]).catch(() => []);
  return owner.length ? owner[0].id : null;
}

// ================= report-issue (strict card-only escalation) =================
export async function reportIssue(scope, input) {
  await requireJobAccess(scope, input.job_id);
  const parent = await one('SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(input.job_id, 'Job'), scope.workspaceId, scope.projectId]);
  if (!parent) fail(404, 'Job not found');
  const notes = str(input.notes, { max: 2000, min: 1, label: 'What did you find' });
  const statuses = await listStatuses(scope).catch(() => []);
  const labels = (statuses || []).map(s => s.label || s);
  const status = labels.includes('Needs Bid') ? 'Needs Bid' : (labels[0] || 'Needs Bid');
  const parentTitle = parent.job_name || parent.job_code;
  const coordinatorId = await coordinatorFor(scope.workspaceId);
  return tx(async db => {
    const job = await createJob(db, scope, {
      contact_id: parent.contact_id,
      address: parent.address || BEATTYVILLE_FACILITY.address,
      status,
      description: `Reported from job ${parent.job_code} (${parentTitle}) by the assigned volunteer. The volunteer performs only the task card; this issue is outside the card and was NOT worked on.\n\nWhat was found:\n${notes}`,
    });
    await db.run('UPDATE field_jobs SET reported_from_job_id=?, job_name=? WHERE id=? AND workspace_id=?', [parent.id, `Reported: ${parentTitle}`.slice(0, 160), job.id, scope.workspaceId]);
    const photos = await db.all('SELECT * FROM field_photos WHERE job_id=? AND workspace_id=?', [parent.id, scope.workspaceId]).catch(() => []);
    let copied = 0;
    for (const p of photos) {
      if (p.deleted_at) continue;
      const cols = Object.keys(p).filter(k => !['id', 'created_at', 'updated_at'].includes(k));
      await db.run(`INSERT INTO field_photos (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(',')})`, cols.map(c => (c === 'job_id' ? job.id : p[c])));
      copied++;
    }
    if (coordinatorId) await db.run('INSERT IGNORE INTO field_job_assignments (workspace_id, job_id, user_id) VALUES (?,?,?)', [scope.workspaceId, job.id, coordinatorId]);
    await writeLog(db, scope, parent.id, KINDS, `Issue reported: new job ${job.job_code} created for oversight (Needs Bid). The card was not extended; the issue was not worked on.`, { source: 'app' });
    await writeLog(db, scope, job.id, KINDS, `Created from a report on job ${parent.job_code}. Evidence: ${copied} photo(s) carried over. Assigned to the Maintenance Coordinator to review, scope, and bid.`, { source: 'app' });
    await activity(db, scope, 'field.maintenance.reported', job.id, parent.job_code);
    return { id: job.id, job_code: job.job_code, status, coordinator_user_id: coordinatorId, photos_copied: copied };
  });
}

// ================= assets register =================
// The pool returns DATE columns as JS Date objects (dateStrings: false in src/db.js), so every
// date leaving this module is normalized to a 'YYYY-MM-DD' string first.
export const dateStr = (v) => (v == null ? null : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)));
// Building Components life maths (pure): age from installed_on; remaining life only when the
// owner has set lifespan_years — the app never invents a lifespan. Status bands: under 75% of
// life used = 'ok', 75-100% = 'due' (plan replacement), past the lifespan = 'past'.
export function assetLife(asset, now = new Date()) {
  const installedDay = dateStr(asset?.installed_on);
  const installed = installedDay ? new Date(installedDay + 'T00:00:00Z') : null;
  const lifespan = asset?.lifespan_years == null || asset?.lifespan_years === '' ? null : Number(asset.lifespan_years);
  if (!installed || Number.isNaN(installed.getTime())) return { age_years: null, lifespan_years: lifespan, remaining_years: null, pct_used: null, status: 'unknown' };
  const ageYears = Math.max(0, (now.getTime() - installed.getTime()) / (365.25 * 24 * 3600 * 1000));
  const age = Math.round(ageYears * 10) / 10;
  if (lifespan == null || !(lifespan > 0)) return { age_years: age, lifespan_years: null, remaining_years: null, pct_used: null, status: 'unknown' };
  const remaining = Math.round((lifespan - ageYears) * 10) / 10;
  const pct = Math.round((ageYears / lifespan) * 100);
  return { age_years: age, lifespan_years: lifespan, remaining_years: remaining, pct_used: pct, status: pct >= 100 ? 'past' : pct >= 75 ? 'due' : 'ok' };
}
const lifespanOf = (input) => {
  if (input.lifespan_years === undefined || input.lifespan_years === null || input.lifespan_years === '') return null;
  const n = Number(input.lifespan_years);
  if (!Number.isFinite(n) || n < 0 || n > 150) fail(400, 'Lifespan must be between 0 and 150 years');
  return n;
};
export async function saveAsset(scope, input) {
  const name = str(input.name, { max: 160, min: 1, label: 'Equipment name' });
  const category = str(input.category, { max: 60, label: 'Category' }) || '';
  const location = str(input.location, { max: 120, label: 'Location' }) || '';
  const make = str(input.make, { max: 80, label: 'Make' }) || '';
  const model = str(input.model, { max: 80, label: 'Model' }) || '';
  const serial = str(input.serial, { max: 80, label: 'Serial' }) || '';
  const notes = str(input.notes, { max: 500, label: 'Notes' }) || '';
  const installedOn = input.installed_on ? str(input.installed_on, { max: 10, label: 'Installed date' }) : null;
  const lifespanYears = lifespanOf(input);
  const id = input.id ? idOf(input.id) : null;
  return tx(async db => {
    if (id) {
      const r = await db.run(
        `UPDATE field_facility_assets SET name=?, category=?, location=?, make=?, model=?, serial=?, installed_on=?, lifespan_years=?, notes=? WHERE id=? AND ${SCOPE}`,
        [name, category, location, make, model, serial, installedOn || null, lifespanYears, notes, id, ...scopeArgs(scope)]
      );
      if (!r.affectedRows) fail(404, 'Component not found');
      await activity(db, scope, 'field.facility_asset.updated', id, name);
      return { id, name };
    }
    const r = await db.run(
      'INSERT INTO field_facility_assets (workspace_id, project_id, name, category, location, make, model, serial, installed_on, lifespan_years, notes, active) VALUES (?,?,?,?,?,?,?,?,?,?,?,1)',
      [scope.workspaceId, scope.projectId, name, category, location, make, model, serial, installedOn || null, lifespanYears, notes]
    );
    await activity(db, scope, 'field.facility_asset.created', r.insertId, name);
    return { id: r.insertId, name };
  });
}

// ================= asset service records (per-component maintenance log) =================
export const SERVICE_KINDS = ['service', 'repair', 'inspection', 'replacement'];
export async function addServiceRecord(scope, input) {
  const assetId = idOf(input.asset_id);
  const kind = SERVICE_KINDS.includes(String(input.kind || '')) ? String(input.kind) : 'service';
  const summary = str(input.summary, { max: 500, min: 1, label: 'What was done' });
  const vendor = str(input.vendor, { max: 120, label: 'Vendor' }) || '';
  const servicedOn = input.serviced_on ? str(input.serviced_on, { max: 10, label: 'Service date' }) : new Date().toISOString().slice(0, 10);
  const nextDueOn = input.next_due_on ? str(input.next_due_on, { max: 10, label: 'Next due date' }) : null;
  let costCents = null;
  if (input.cost !== undefined && input.cost !== null && input.cost !== '') {
    const n = Number(input.cost);
    if (!Number.isFinite(n) || n < 0) fail(400, 'Cost must be a number, 0 or more');
    costCents = Math.round(n * 100);
  }
  return tx(async db => {
    const asset = await db.get(`SELECT id, name FROM field_facility_assets WHERE id=? AND ${SCOPE}`, [assetId, ...scopeArgs(scope)]);
    if (!asset) fail(404, 'Component not found');
    const r = await db.run(
      'INSERT INTO field_asset_service_records (workspace_id, project_id, asset_id, serviced_on, kind, summary, cost_cents, vendor, next_due_on, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, assetId, servicedOn, kind, summary, costCents, vendor, nextDueOn || null, scope.userId || null]
    );
    await activity(db, scope, 'field.facility_asset.serviced', assetId, `${asset.name}: ${summary}`);
    return { id: r.insertId, asset_id: assetId };
  });
}
export async function listServiceRecords(scope, assetId) {
  return q(
    `SELECT id, serviced_on, kind, summary, cost_cents, vendor, next_due_on, created_at FROM field_asset_service_records WHERE asset_id=? AND ${SCOPE} ORDER BY serviced_on DESC, id DESC LIMIT 100`,
    [assetId, ...scopeArgs(scope)]
  ).catch(() => []);
}
export async function assetDetail(scope, assetId) {
  const a = await one(
    `SELECT id, name, category, location, make, model, serial, installed_on, lifespan_years, notes FROM field_facility_assets WHERE id=? AND ${SCOPE} AND active=1`,
    [assetId, ...scopeArgs(scope)]
  ).catch(() => null);
  if (!a) return null;
  const records = await listServiceRecords(scope, assetId);
  return {
    id: a.id, name: a.name, category: a.category, location: a.location, make: a.make, model: a.model, serial: a.serial,
    installed_on: dateStr(a.installed_on), lifespan_years: a.lifespan_years == null ? null : Number(a.lifespan_years), notes: a.notes,
    life: assetLife(a),
    records: records.map(r => ({ id: r.id, serviced_on: dateStr(r.serviced_on), kind: r.kind, summary: r.summary, cost_cents: r.cost_cents == null ? null : Number(r.cost_cents), vendor: r.vendor, next_due_on: dateStr(r.next_due_on) })),
  };
}

// ================= facility calendar (public page) =================
// The maintenance program schedules by DUE MONTHS (a rule's due_months list), not by
// day — the spawner works the same way (isRuleDue). A due card therefore plots on
// the 1st of each due month inside the window, and the page legend says exactly
// that. Projects plot on their real build start date. Nothing else is invented.
export function buildCalendarEntries({ rules = [], jobs = [] } = {}, fromDay, toDay) {
  const entries = [];
  const months = [];
  {
    const d = new Date(fromDay + 'T00:00:00Z');
    const end = new Date(toDay + 'T00:00:00Z');
    while (d <= end) { months.push({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 }); d.setUTCMonth(d.getUTCMonth() + 1, 1); }
  }
  for (const r of rules) {
    const due = dueMonthsOf(r);
    for (const m of months) {
      if (!due.includes(m.month)) continue;
      const date = `${m.year}-${String(m.month).padStart(2, '0')}-01`;
      if (date < fromDay || date > toDay) continue;
      entries.push({ date, kind: 'card', title: r.title || 'Task card', assignee: r.assignee_name || null, frequency: r.frequency || null, month_due: true });
    }
  }
  for (const j of jobs) {
    const start = dateStr(j.date_build_start);
    if (!start || start < fromDay || start > toDay) continue;
    if (['Completed', 'Paid'].includes(j.status)) continue;
    const end = dateStr(j.date_build_end);
    entries.push({ date: start, kind: 'project', title: j.title || j.job_code || 'Project', job_id: j.id, job_code: j.job_code || null, status: j.status || '', end: end && end > start ? end : null, assignees: Array.isArray(j.assignees) ? j.assignees : [] });
  }
  entries.sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title));
  return entries;
}

export async function facilityCalendarData(scope, fromDay, toDay) {
  const rules = await q(`SELECT title, frequency, due_months, assignee_name FROM field_maintenance_rules
    WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY title`, scopeArgs(scope)).catch(() => []);
  const jobs = await q(`SELECT j.id, j.job_code, j.job_name, j.status, j.date_build_start, j.date_build_end, c.name AS customer_name
    FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE j.workspace_id=? AND j.project_id=? AND j.deleted_at IS NULL AND j.archived_at IS NULL AND j.date_build_start IS NOT NULL
    ORDER BY j.date_build_start`, scopeArgs(scope)).catch(() => []);
  if (jobs.length) {
    const assigns = await q(`SELECT a.job_id, u.name FROM field_job_assignments a JOIN users u ON u.id=a.user_id WHERE a.workspace_id=? AND a.job_id IN (?)`, [scope.workspaceId, jobs.map(j => j.id)]).catch(() => []);
    for (const j of jobs) { j.title = j.job_name || j.customer_name || j.job_code; j.assignees = assigns.filter(a => Number(a.job_id) === Number(j.id)).map(a => a.name || ''); }
  }
  return buildCalendarEntries({ rules, jobs }, fromDay, toDay);
}

// ================= public Maintenance Log page =================
export const hashAccessKey = (key) => createHash('sha256').update(String(key ?? ''), 'utf8').digest('hex');
export function keyMatches(storedHash, key) {
  if (!storedHash || !key) return false;
  const a = Buffer.from(String(storedHash)); const b = Buffer.from(hashAccessKey(key));
  return a.length === b.length && timingSafeEqual(a, b);
}
const SLUG = /^[a-z0-9][a-z0-9-]{2,59}$/;
export async function facilityPageForScope(scope) {
  const row = await one(`SELECT id, slug, enabled FROM field_facility_pages WHERE ${SCOPE}`, scopeArgs(scope)).catch(() => null);
  if (!row) return null;
  const hashes = await one(`SELECT elder_key_hash, volunteer_key_hash FROM field_facility_pages WHERE id=? AND ${SCOPE}`, [row.id, ...scopeArgs(scope)]).catch(() => null);
  const builder = await one(`SELECT org_key, property_id, display_name, settings FROM field_facility_pages WHERE id=? AND ${SCOPE}`, [row.id, ...scopeArgs(scope)]).catch(() => null);
  return { id: row.id, slug: row.slug, enabled: Number(row.enabled), elder_key_set: !!hashes?.elder_key_hash, volunteer_key_set: !!hashes?.volunteer_key_hash, org_key: builder?.org_key || '', property_id: builder?.property_id || null, display_name: builder?.display_name || '', has_settings: !!builder?.settings };
}
export async function facilityPageBySlug(slug) {
  if (!SLUG.test(String(slug || ''))) return null;
  return one('SELECT * FROM field_facility_pages WHERE slug=? AND enabled=1 AND workspace_id IS NOT NULL AND project_id IS NOT NULL', [slug]);
}
export async function saveFacilityPage(scope, input) {
  const slug = String(input.slug || '').trim().toLowerCase();
  if (!SLUG.test(slug)) fail(400, 'Address must be 3-60 characters: lowercase letters, numbers, hyphens');
  const clash = await one('SELECT id FROM field_facility_pages WHERE slug=? AND NOT (workspace_id=? AND project_id=?)', [slug, scope.workspaceId, scope.projectId]);
  if (clash) fail(409, 'That facility address is taken');
  const sets = { slug, enabled: input.enabled === undefined ? undefined : (input.enabled ? 1 : 0) };
  if (input.elder_key) sets.elder_key_hash = hashAccessKey(str(input.elder_key, { max: 200, min: 4, label: 'Elder key' }));
  if (input.volunteer_key) sets.volunteer_key_hash = hashAccessKey(str(input.volunteer_key, { max: 200, min: 4, label: 'Volunteer key' }));
  return tx(async db => {
    const row = await db.get(`SELECT * FROM field_facility_pages WHERE ${SCOPE} FOR UPDATE`, scopeArgs(scope));
    if (row) {
      const cols = Object.entries(sets).filter(([, v]) => v !== undefined);
      if (cols.length) await db.run(`UPDATE field_facility_pages SET ${cols.map(([k]) => `${k}=?`).join(', ')} WHERE id=? AND ${SCOPE}`, [...cols.map(([, v]) => v), row.id, ...scopeArgs(scope)]);
      await activity(db, scope, 'field.facility_page.updated', row.id, slug);
      return { id: row.id, slug, enabled: sets.enabled === undefined ? Number(row.enabled) : sets.enabled, elder_key_set: !!(sets.elder_key_hash || row.elder_key_hash), volunteer_key_set: !!(sets.volunteer_key_hash || row.volunteer_key_hash) };
    }
    if (!sets.elder_key_hash && !sets.volunteer_key_hash) fail(400, 'Set at least one access key');
    const r = await db.run('INSERT INTO field_facility_pages (workspace_id, project_id, slug, elder_key_hash, volunteer_key_hash, enabled) VALUES (?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, slug, sets.elder_key_hash || '', sets.volunteer_key_hash || '', sets.enabled === undefined ? 1 : sets.enabled]);
    await activity(db, scope, 'field.facility_page.created', r.insertId, slug);
    return { id: r.insertId, slug, enabled: sets.enabled === undefined ? 1 : sets.enabled, elder_key_set: !!sets.elder_key_hash, volunteer_key_set: !!sets.volunteer_key_hash };
  });
}
export function facilityCookieValue(page, tier, userId = 0) {
  const payload = Buffer.from(JSON.stringify({ s: page.slug, t: tier, u: userId || 0 })).toString('base64url');
  const keyHash = tier === 'elder' ? page.elder_key_hash : page.volunteer_key_hash;
  const mac = createHmac('sha256', config.sessionSecret || '').update(`facility:${page.slug}:${tier}:${userId || 0}:${keyHash}`).digest('base64url');
  return `${payload}.${mac}`;
}
export function facilityCookieRead(page, value) {
  try {
    const [payload, mac] = String(value || '').split('.');
    if (!payload || !mac) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.s !== page.slug || !['elder', 'volunteer'].includes(data.t)) return null;
    const expect = facilityCookieValue(page, data.t, data.u).split('.')[1];
    const a = Buffer.from(mac); const b = Buffer.from(expect);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    return data;
  } catch { return null; }
}

export async function facilityTitle(page) {
  if (page.display_name) return page.display_name;
  if (page.property_id) {
    const prop = await one('SELECT name FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=?', [page.property_id, page.workspace_id, page.project_id]).catch(() => null);
    if (prop?.name) return prop.name;
  }
  const p = await one('SELECT name FROM projects WHERE id=? AND workspace_id=?', [page.project_id, page.workspace_id]).catch(() => null);
  return p?.name || 'Facility';
}
export async function facilityAddressLines(page) {
  let address = page.address_line || '';
  if (!address && page.property_id) {
    const prop = await one('SELECT address_line1, city, state, postal FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=?', [page.property_id, page.workspace_id, page.project_id]).catch(() => null);
    if (prop) address = [prop.address_line1, [prop.city, prop.state].filter(Boolean).join(', '), prop.postal].filter(Boolean).join(' ').trim();
  }
  return { address, contact: page.contact_line || '' };
}
const jobTitle = (j) => j.job_name || j.job_code;
async function jobsWithAssignees(scope, where, args = []) {
  const rows = await q(`SELECT j.id, j.job_code, j.job_name, j.status, j.address, j.price_cents, j.date_completed, j.reported_from_job_id, j.created_at
    FROM field_jobs j WHERE j.workspace_id=? AND j.project_id=? AND j.deleted_at IS NULL AND (${where}) ORDER BY j.created_at DESC LIMIT 200`, [scope.workspaceId, scope.projectId, ...args]).catch(() => []);
  if (!rows.length) return [];
  const ids = rows.map(r => r.id);
  const assigns = await q(`SELECT a.job_id, u.id AS user_id, u.name FROM field_job_assignments a JOIN users u ON u.id=a.user_id WHERE a.workspace_id=? AND a.job_id IN (?)`, [scope.workspaceId, ids]).catch(() => []);
  for (const r of rows) r.assignees = assigns.filter(a => Number(a.job_id) === Number(r.id)).map(a => ({ id: a.user_id, name: a.name || '' }));
  return rows;
}
export async function facilityLogData(scope) {
  const [open, current, history, assets, stock, volunteers, logEntries] = await Promise.all([
    jobsWithAssignees(scope, "j.reported_from_job_id IS NOT NULL OR j.status='Needs Bid'"),
    jobsWithAssignees(scope, "j.status IN ('Scheduled', 'In Progress')"),
    jobsWithAssignees(scope, "j.status IN ('Completed', 'Paid')"),
    q(`SELECT a.id, a.name, a.category, a.location, a.make, a.model, a.serial, a.installed_on, a.lifespan_years, a.notes,
        (SELECT MAX(r.serviced_on) FROM field_asset_service_records r WHERE r.asset_id=a.id AND r.workspace_id=a.workspace_id AND r.project_id=a.project_id) AS last_service_on,
        (SELECT COUNT(*) FROM field_asset_service_records r WHERE r.asset_id=a.id AND r.workspace_id=a.workspace_id AND r.project_id=a.project_id) AS service_count
        FROM field_facility_assets a WHERE a.workspace_id=? AND a.project_id=? AND a.active=1 ORDER BY a.category, a.name`, scopeArgs(scope)).catch(() => []),
    q(`SELECT i.name AS item, l.name AS location, s.on_hand_milli FROM field_stock_levels s
         JOIN field_stock_locations l ON l.id=s.location_id AND l.workspace_id=s.workspace_id
         JOIN books_inventory_items i ON i.id=s.item_id
         WHERE s.workspace_id=? AND s.project_id=? ORDER BY l.name, i.name LIMIT 300`, [scope.workspaceId, scope.projectId]).catch(() => []),
    q(`SELECT DISTINCT u.id, u.name FROM users u WHERE u.workspace_id=? AND (u.id IN (SELECT user_id FROM field_job_assignments WHERE workspace_id=? AND job_id IN (SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=?))
         OR u.id IN (SELECT ur.user_id FROM field_user_roles ur JOIN field_roles r ON r.id=ur.role_id WHERE ur.workspace_id=? AND r.name='Crew')) ORDER BY u.name`, [scope.workspaceId, scope.workspaceId, scope.workspaceId, scope.projectId, scope.workspaceId]).catch(() => []),
    q(`SELECT l.id, l.job_id, l.said, l.created_at, j.job_code, j.job_name, u.name AS actor_name
         FROM field_log l
         JOIN field_jobs j ON j.id=l.job_id AND j.workspace_id=l.workspace_id
         LEFT JOIN users u ON u.id=l.user_id
         WHERE l.workspace_id=? AND j.project_id=? AND l.kind='maintenance'
         ORDER BY l.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId]).catch(() => []),
  ]);
  const pub = (j, money) => ({ id: j.id, code: j.job_code, title: jobTitle(j), status: j.status, address: j.address || '', reported: !!j.reported_from_job_id, completed_on: j.date_completed || null, assignees: j.assignees.map(a => a.name), ...(money ? { bid: j.price_cents == null ? null : Number(j.price_cents) } : {}) });
  return {
    open: open.map(j => pub(j, true)),
    current: current.map(j => pub(j, true)),
    history: history.map(j => pub(j, true)),
    inventory: {
      assets: assets.map(a => ({ id: a.id, name: a.name, category: a.category, location: a.location, make: a.make, model: a.model, serial: a.serial, installed_on: dateStr(a.installed_on), lifespan_years: a.lifespan_years == null ? null : Number(a.lifespan_years), notes: a.notes, life: assetLife(a), last_service_on: dateStr(a.last_service_on), service_count: Number(a.service_count || 0) })),
      stock: stock.map(s => ({ item: s.item, location: s.location, on_hand: Number(s.on_hand_milli) / 1000 })),
    },
    volunteers: volunteers.map(v => ({ id: v.id, name: v.name || '' })),
    log_entries: logEntries.map(e => ({
      id: e.id,
      date: e.created_at ? String(e.created_at).slice(0, 10) : '',
      task: e.job_name || e.job_code,
      volunteer: e.actor_name || 'System',
      note: e.said || '',
    })),
  };
}
export async function facilityVolunteerData(scope, userId) {
  const mine = await jobsWithAssignees(scope, 'j.id IN (SELECT job_id FROM field_job_assignments WHERE workspace_id=? AND user_id=?)', [scope.workspaceId, userId]);
  const checklists = await listJobChecklists(scope).catch(() => []);
  const byJob = new Map();
  for (const c of checklists) { if (!byJob.has(Number(c.job_id))) byJob.set(Number(c.job_id), []); byJob.get(Number(c.job_id)).push(c); }
  const all = await q('SELECT job_code, job_name, status FROM field_jobs WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 200', [scope.workspaceId, scope.projectId]).catch(() => []);
  const details = [];
  for (const j of mine) {
    const full = await one('SELECT description FROM field_jobs WHERE id=? AND workspace_id=?', [j.id, scope.workspaceId]);
    details.push({
      code: j.job_code, title: jobTitle(j), status: j.status, address: j.address || '',
      description: full?.description || '',
      checklists: (byJob.get(Number(j.id)) || []).map(c => ({ name: c.name, items: (c.items || []).map(i => ({ text: i.text, done: !!Number(i.done) })) })),
    });
  }
  return { mine: details, projects: all.map(j => ({ code: j.job_code, title: jobTitle(j), status: j.status })) };
}

export async function facilityConsoleViewModel(scope, year = easternYearMonth().year) {
  const [rules, page, logData] = await Promise.all([
    listRules(scope),
    facilityPageForScope(scope),
    facilityLogData(scope),
  ]);
  const cardsForGrid = rules.map(r => ({
        card_code: r.sf_code || `RULE-${r.id}`,
        sf_group: String(r.sf_code || '').split('-')[0] || 'SF',
        task_name: r.title,
        assigned_volunteer: r.assignee_name || null,
        unassigned: !r.assignee_name && !r.assignee_user_id,
        frequency: r.frequency,
        due_months: dueMonthsOf(r),
      }));
  const completions = [];
  for (const r of rules) {
    if (r.last_generated_period && String(r.last_generated_period).startsWith(`${year}-`)) {
      const m = Number(String(r.last_generated_period).slice(5, 7));
      if (m >= 1 && m <= 12) completions.push({ card_code: r.sf_code || `RULE-${r.id}`, month: m });
    }
  }
  return {
    facility: BEATTYVILLE_FACILITY,
    page,
    rules,
    schedule_grid: buildYearlyScheduleGrid({ year, cards: cardsForGrid, completions }),
    safety_library: SAFETY_LIBRARY_21,
    backlog_jobs: rules.length ? BEATTYVILLE_BACKLOG_JOBS : [],
    backlog_totals: rules.length ? computeBacklogTotals() : null,
    support_docs: SUPPORT_DOCUMENT_TEMPLATES,
    open_escalations: logData.open,
    current_projects: logData.current,
    history_projects: logData.history,
    inventory: logData.inventory,
    log_entries: logData.log_entries,
  };
}
