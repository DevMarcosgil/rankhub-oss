/**
 * RankHub ROS — Store Adapter (Muse, 2026-12-11; extended by Gemini 2026-12-11)
 *
 * The complete bridge between the ROS v11 + Waves 1-5 suite (src/ros/ros-*-engine.js +
 * ros-*-plugin.js) and the app's real data. Implements all 61 `store.*` methods
 * on top of the app's existing stores and additive ROS tables — zero parallel
 * data paths:
 *   jobs      -> src/field/store.js (listJobs / readJob / createJobTx / moveJob / addCost)
 *   contacts  -> src/crm/store.js (createContactTx / readPipeline / dealVisibilitySql)
 *   messages  -> src/crm/messaging.js (listConversations + crm_messages)
 *   approvals -> src/pm/approvals.js (listApprovals / decideApproval)
 *   invoices  -> src/crm/payments.js (crm_documents + recordPayment)
 *   books     -> src/books/charts.js (setupBook)
 *   schedule  -> field_calendar_events (src/field/calendar-events.js table)
 *   calls     -> crm_call_logs (src/crm/calls.js table)
 *   photos    -> field_photos, notes -> field_log (field/store writeLog)
 *   branding  -> projects.brand_key + field_workspace_kv (src/field/project-branding.js)
 *   ROS plans -> ros_job_change_requests + ros_service_followups (migration 737,
 *                via ros-service-records.js; request_id-idempotent saves)
 *
 * Money is integer cents everywhere. Every query is scoped by
 * workspace_id + project_id. Dates are normalized to strings because the
 * mysql2 pool returns DATE/DATETIME columns as JS Date objects.
 *
 * Job change requests and customer follow-ups use migration 737 through
 * ros-service-records.js. No invoice, message or proposal is issued on save.
 *
 * Construction: createRosStoreAdapter(scopeOrFn) where scopeOrFn is either
 * a fixed scope { workspaceId, projectId, userId, role } or a function
 * (projectId) => scope, for per-request wiring in app.js.

 */

import { randomUUID } from 'node:crypto';
import { filePhotoDraft } from '../field/photos.js';
import { parseEventInput } from '../field/calendar-events.js';
import { requireJobAccess } from '../field/job-access.js';
import { txRetry, fail } from '../crm/store.js';
import { validDay } from './ros-schedule-engine.js';
import { getNextJobStep } from './ros-contractor-workflows.js';
import { listEstimates } from '../field/estimating.js';
import { maskMoneyText } from '../field/team.js';
import { conversationList, relatedReads } from './ros-related-reads.js';
import { briefRecords, dueBriefs } from './job-brief.js';
import { serviceRecords } from './ros-service-records.js';
import { jobFilterSql, photoFilterSql } from '../field/job-access.js';
import { q, one } from '../db.js';
import * as fieldStore from '../field/store.js';
import { tx as crmTx, createContactTx, readPipeline as crmReadPipeline, dealVisibilitySql } from '../crm/store.js';
import { createContactFull } from '../crm/contacts-extra.js';
import { readLinks } from '../crm/reputation-rules.js';
import { listConversations as crmListConversations, normalizeAddress, eligibility } from '../crm/messaging.js';
import { propertyWork, createPropertyDraft } from './ros-pm-work-orders.js';
import { listApprovals as pmListApprovals, decideApproval as pmDecideApproval } from '../pm/approvals.js';
import { recordPayment as crmRecordPayment, createDocument as crmCreateDocument, readDocument as crmReadDocument, addLine as crmAddLine, finalize as crmFinalize } from '../crm/payments.js';
import { setupBook, settingsRow } from '../books/charts.js';
import { jobNotebookNotes } from '../integrations/rankhub-notes.js'; // F1/B2
import { projectBrandKey } from '../field/project-branding.js';
import { BRAND_PALETTES } from './ros-branding-guard.js';

// ---------------------------------------------------------------- helpers

const APPROVED_BRAND_KEYS = new Set(['crr', 'cps', 'cpr', 'realty', 'cbr', 'default']);

const dateStr = (v) => {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};
const dtStr = (v) => {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.toISOString();
  return String(v).replace(' ', 'T');
};
const timeStr = (v) => {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(11, 16);
  const m = String(v).match(/(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : null;
};
const cents = (v) => (v == null ? null : Number(v));
const dollars = (c) => (Number(c) / 100).toFixed(2);

function addMonthsIso(isoBase, monthsToAdd) {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(String(isoBase || ''))
    ? String(isoBase)
    : new Date().toISOString().slice(0, 10);
  const [yr, mo, dy] = base.split('-').map(Number);
  const totalMonths = (yr * 12 + (mo - 1)) + Number(monthsToAdd || 12);
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonthIndex = ((totalMonths % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(dy, maxDay);
  return new Date(Date.UTC(targetYear, targetMonthIndex, clampedDay)).toISOString().slice(0, 10);
}

const STAGE_BY_LABEL = {
  'needs bid': 'needs_bid',
  incoming: 'needs_bid',
  'bid submitted': 'bid_submitted',
  'follow-up': 'bid_submitted',
  sold: 'approved',
  scheduled: 'scheduled',
  'pre-production': 'scheduled',
  'in progress': 'in_progress',
  'post-production': 'in_progress',
  completed: 'completed',
  invoiced: 'invoiced',
  paid: 'paid',
  canceled: 'canceled',
  cancelled: 'canceled',
  unqualified: 'lost',
  'appt scheduled': 'visit_scheduled',
};
const LABEL_BY_STAGE = {
  needs_bid: 'Needs Bid',
  bid_submitted: 'Bid Submitted',
  approved: 'Sold',
  scheduled: 'Scheduled',
  in_progress: 'In Progress',
  invoiced: 'Invoiced',
  paid: 'Paid',
};
export const stageOfLabel = (label) =>
  STAGE_BY_LABEL[String(label || '').trim().toLowerCase()] ||
  String(label || 'needs_bid').trim().toLowerCase().replace(/\s+/g, '_');
export const labelForStage = (key) => LABEL_BY_STAGE[String(key || '').trim().toLowerCase()] || null;

const jobShape = (j, scope) => ({
  id: Number(j.id),
  project_id: Number(j.project_id),
  job_code: j.job_code || '',
  title: j.job_name || (j.description ? String(j.description).split('\n')[0].slice(0, 120) : '') || j.type || 'Job',
  status: j.status || '',
  stage: stageOfLabel(j.status),
  customer_id: j.contact_id != null ? Number(j.contact_id) : null,
  customer_name: j.customer_name || j.company || '',
  phone: j.customer_phone || '',
  address: j.address || '',
  description: j.description || '',
  type: j.type || '',
  amount_cents: scope.canMoney === false ? null : cents(j.price_cents),
  quoted_cents: scope.canMoney === false ? null : cents(j.price_cents),
  total_cents: scope.canMoney === false ? null : cents(j.price_cents),
  scheduled_date: dateStr(j.date_build_start),
  starred: !!Number(j.starred || 0),
  bid_sent_at: dtStr(j.status_changed_at),
  created_at: dtStr(j.created_at),
  updated_at: dtStr(j.updated_at),
});

const invoiceShape = (d) => {
  const total = Number(d.total_cents || 0);
  const paid = Number(d.paid_cents || 0);
  const credited = Number(d.credited_cents || 0);
  return {
    id: Number(d.id),
    source: 'crm',
    can_record_crm_payment: true,
    project_id: Number(d.project_id),
    customer_id: d.contact_id != null ? Number(d.contact_id) : null,
    customer_name: d.contact_name || '',
    invoice_number: d.number || `Invoice #${d.id}`, // F1/B4: never fabricate a counter-style INV-#### number for an unnumbered draft — it collides with a real invoice number
    title: d.title || d.number || `DOC-${d.id}`,
    status: d.status || 'draft',
    total_cents: total,
    amount_cents: total,
    paid_cents: paid,
    balance_cents: total - paid - credited,
    due_date: dateStr(d.due_date),
    issue_date: dateStr(d.issue_date),
    field_job_id: d.field_job_id != null ? Number(d.field_job_id) : null,
    created_at: dtStr(d.created_at),
    updated_at: dtStr(d.updated_at),
  };
};

const contactShape = (c) => ({
  id: Number(c.id),
  project_id: c.project_id != null ? Number(c.project_id) : null,
  name: c.name || '',
  phone: c.phone || c.phone_mobile || '',
  email: c.email || '',
  address: [c.address_line1, c.city, c.state, c.postal].filter(Boolean).join(', '),
  health_score: c.health_score == null ? null : Number(c.health_score), // KW Wave 1 F1: cached database-health score
});

// The photo API defaults to the workspace's first project when the URL omits
// project. Select flags instead of loading hundreds of binary previews per job.
const photoColumns = `p.id, p.project_id, p.job_id, p.kind, p.stage, p.caption, p.taken_at, p.created_at,
  (p.thumb IS NOT NULL OR p.annotated_thumb IS NOT NULL) AS has_preview`;
const photoShape = (p, scope) => ({
  id: Number(p.id),
  project_id: Number(p.project_id),
  job_id: p.job_id != null ? Number(p.job_id) : null,
  kind: p.kind || 'photo',
  label: (scope.canMoney === false ? maskMoneyText(p.caption) : p.caption) || 'Job Photo',
  caption: scope.canMoney === false ? maskMoneyText(p.caption) : p.caption || '',
  phase: p.stage || 'during',
  stage: p.stage || 'during',
  url: `/api/v1/field/photos/${Number(p.id)}/original`,
  // Display URL must serve image BYTES: /original redirects Drive-backed
  // photos to the Drive viewer (an HTML page an <img> cannot decode).
  // /thumb serves the stored JPEG thumb for both local and Drive photos.
  thumb_url: `/api/v1/field/photos/${Number(p.id)}/thumb`,
  taken_at: dtStr(p.taken_at || p.created_at),
  created_at: dtStr(p.created_at),
});

const eventShape = (e, job) => {
  // Classic stores timed events in UTC and all-day events as bare calendar dates.
  const wallTime = (instant) => {
    if (!instant || Number(e.all_day)) return instant;
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(instant));
    const v = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return `${v.year}-${v.month}-${v.day}T${v.hour}:${v.minute}`;
  };
  const start = wallTime(e.start_at);
  const end = wallTime(e.end_at);
  return {
    id: Number(e.id),
    project_id: Number(e.project_id),
    job_id: e.job_id != null ? Number(e.job_id) : null,
    title: e.title || 'Scheduled Stop',
    customer_name: job?.customer_name || '',
    address: e.location || job?.address || '',
    phone: job?.customer_phone || '',
    date: dateStr(start),
    start_time: timeStr(start),
    end_time: timeStr(end),
    time_label: Number(e.all_day) ? 'All day' : `${timeStr(start) || '08:00'} – ${timeStr(end) || '12:00'}`,
    status: 'scheduled',
    start_at: dtStr(e.start_at),
  };
};

async function projectRow(scope) {
  return one('SELECT id, workspace_id, name, brand_key FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId])
    .catch(() => one('SELECT id, workspace_id, name FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]));
}

// A CRM receipt does not settle Classic receivables. Only show a settled job
// when all issued invoices are covered and no separately tracked A/R is open.
async function displayJobRows(rows, scope) {
  const jobs = rows.map((j) => jobShape(j, scope));
  const ids = jobs.filter((j) => j.stage === 'invoiced').map((j) => j.id);
  if (!ids.length || scope.canMoney === false) return jobs;
  const settled = await q(
    `SELECT d.field_job_id FROM crm_documents d
       WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice'
       AND d.field_job_id IN (${ids.map(() => '?').join(',')}) AND d.status NOT IN ('draft','void','canceled','cancelled')
       AND NOT EXISTS (SELECT 1 FROM field_ar ar WHERE ar.workspace_id=d.workspace_id AND ar.project_id=d.project_id
          AND ar.job_id=d.field_job_id AND (ar.amount_cents IS NULL OR COALESCE(ar.paid_cents,0)<ar.amount_cents))
     GROUP BY d.field_job_id
     HAVING SUM(d.status='paid' AND d.paid_cents>0)>0 AND
       SUM(d.total_cents IS NULL OR d.total_cents>COALESCE(d.paid_cents,0)+COALESCE(d.credited_cents,0))=0`,
    [scope.workspaceId, scope.projectId, ...ids]);
  const paid = new Set(settled.map((row) => Number(row.field_job_id)));
  return jobs.map((j) => paid.has(j.id) ? { ...j, stage: 'paid', status: labelForStage('paid') } : j);
}

async function listJobRows(scope, search = '') {
  const rows = await fieldStore.listJobs(scope, { search });
  return displayJobRows(rows, scope);
}

async function listInvoiceRows(scope, kind = 'invoice', jobId = null) {
  const rows = await q(
    `SELECT d.*, c.name AS contact_name FROM crm_documents d
       LEFT JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
      WHERE d.workspace_id=? AND d.project_id=? AND d.kind=?${jobId ? ' AND d.field_job_id=?' : ''}
      ORDER BY d.id DESC LIMIT 300`,
    [scope.workspaceId, scope.projectId, kind, ...(jobId ? [jobId] : [])]);
  const crmInvoices = rows.map(invoiceShape);
  if (kind !== 'invoice' || scope.canMoney === false) return crmInvoices;
  const arRows = await q(
    `SELECT a.*, j.job_code, j.contact_id, COALESCE(c.name, j.company, '') AS contact_name
       FROM field_ar a
       JOIN field_jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id AND j.deleted_at IS NULL
       LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=a.workspace_id
      WHERE a.workspace_id=? AND a.project_id=?${jobId ? ' AND a.job_id=?' : ''}
      ORDER BY a.id DESC LIMIT 300`,
    [scope.workspaceId, scope.projectId, ...(jobId ? [jobId] : [])]).catch(() => []);
  const fieldAr = arRows.map((a) => {
    const total = Number(a.amount_cents || 0);
    const paid = Number(a.paid_cents || 0);
    const balance = total - paid;
    return {
      id: Number(a.id),
      source: 'field_ar',
      can_record_crm_payment: false,
      project_id: Number(a.project_id),
      customer_id: a.contact_id != null ? Number(a.contact_id) : null,
      customer_name: a.contact_name || '',
      job_code: a.job_code || '',
      invoice_number: a.invoice_no || `A/R #${a.id}`,
      title: a.invoice_no || (a.job_code ? `A/R · ${a.job_code}` : `A/R #${a.id}`),
      status: balance > 0 ? 'issued' : 'paid',
      total_cents: total,
      amount_cents: total,
      paid_cents: paid,
      balance_cents: balance,
      due_date: dateStr(a.due_date),
      issue_date: dateStr(a.invoice_date),
      field_job_id: a.job_id != null ? Number(a.job_id) : null,
      created_at: dtStr(a.created_at),
      updated_at: dtStr(a.updated_at),
    };
  });
  // F1/B4: one number, one document. A Field A/R line can carry a hand-entered number that
  // matches a CRM invoice number in this project (e.g. both read INV-0002 for different
  // amounts). Qualify the A/R line's display number with its job code so the two records
  // are never presented as the same invoice; CRM numbers are never rewritten.
  const crmNumbers = new Set(crmInvoices.map((i) => String(i.invoice_number || '').trim().toLowerCase()).filter(Boolean));
  for (const a of fieldAr) {
    const key = String(a.invoice_number || '').trim().toLowerCase();
    if (key && crmNumbers.has(key)) {
      const qualified = `${a.invoice_number} · A/R${a.job_code ? ` ${a.job_code}` : ''}`;
      a.invoice_number = qualified;
      if (a.title && String(a.title).trim().toLowerCase() === key) a.title = qualified;
    }
  }
  return [...crmInvoices, ...fieldAr];
}

async function listContactRows(scope) {
  const rows = await q(
    `SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL
      ORDER BY name, id LIMIT 500`,
    [scope.workspaceId, scope.projectId]);
  return rows.map(contactShape);
}

async function listCallRows(scope) {
  const rows = await q(
    `SELECT l.*, linked.id AS linked_job_id, c.name AS contact_name, c.phone AS contact_phone, d.label AS disposition_label,
            EXISTS (SELECT 1 FROM crm_call_logs l2
                     WHERE l2.workspace_id = l.workspace_id AND l2.project_id = l.project_id
                       AND l2.contact_id = l.contact_id AND l2.id > l.id AND l2.direction = 'outbound') AS returned_flag
       FROM crm_call_logs l
       LEFT JOIN ros_call_jobs link ON link.call_id=l.id AND link.workspace_id=l.workspace_id AND link.project_id=l.project_id
       LEFT JOIN field_jobs linked ON linked.id=link.job_id AND linked.workspace_id=l.workspace_id AND linked.project_id=l.project_id
         AND linked.deleted_at IS NULL AND linked.archived_at IS NULL
       LEFT JOIN crm_contacts c ON c.id=l.contact_id AND c.workspace_id=l.workspace_id AND c.project_id=l.project_id
       LEFT JOIN crm_call_dispositions d ON d.id=l.disposition_id AND d.workspace_id=l.workspace_id AND d.project_id=l.project_id
      WHERE l.workspace_id=? AND l.project_id=? ORDER BY l.called_at DESC, l.id DESC LIMIT 200`,
    [scope.workspaceId, scope.projectId]);
  return rows.map((l) => {
    const label = String(l.disposition_label || '').toLowerCase();
    const outcome = label.includes('miss') ? 'missed'
      : label.includes('voicemail') || label.includes('voice mail') ? 'voicemail'
      : label.includes('callback') || label.includes('call back') ? 'callback_needed'
      : label ? label.replace(/\s+/g, '_') : 'answered';
    return {
      id: Number(l.id),
      project_id: Number(l.project_id),
      contact_id: l.contact_id != null ? Number(l.contact_id) : null,
      caller_name: l.contact_name || 'Unknown Caller',
      phone: l.contact_phone || '',
      direction: l.direction || 'inbound',
      outcome,
      // A missed call is "returned" once any later outbound call to the same
      // contact exists in the log — before this, returned was hardcoded
      // false and Today counted every missed call forever (R-01, 2026-12-15).
      returned: !!Number(l.returned_flag || 0),
      notes: l.note || '',
      job_id: l.linked_job_id == null ? null : Number(l.linked_job_id),
      created_at: dtStr(l.called_at || l.created_at),
    };
  });
}

const businessDate = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
async function listEventRows(scope, target) {
  // Read the selected week with a margin on either side for UTC offsets.
  const day = validDay(target) ? String(target) : businessDate();
  const filter = await jobFilterSql(scope, 'e.job_id');
  const rows = await q(
    `SELECT e.*, j.job_code, j.address AS job_address, c.name AS customer_name, c.phone AS customer_phone
       FROM field_calendar_events e
       LEFT JOIN field_jobs j ON j.id=e.job_id AND j.workspace_id=e.workspace_id AND j.project_id=e.project_id
       LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id
      WHERE e.workspace_id=? AND e.project_id=?${filter.sql}
        AND e.start_at >= DATE_SUB(?, INTERVAL 7 DAY) AND e.start_at < DATE_ADD(?, INTERVAL 8 DAY)
      ORDER BY e.start_at, e.id`,
    [scope.workspaceId, scope.projectId, ...filter.args, day, day]);
  return rows.map((e) => eventShape(e, { customer_name: e.customer_name, customer_phone: e.customer_phone, address: e.job_address }));
}

async function listPaymentRows(scope) {
  const rows = await q(
    `SELECT p.* FROM crm_manual_payments p
      WHERE p.workspace_id=? AND p.project_id=? AND p.reversed_at IS NULL ORDER BY p.received_on DESC, p.id DESC LIMIT 500`,
    [scope.workspaceId, scope.projectId]);
  return rows.map((p) => ({
    id: Number(p.id),
    project_id: Number(p.project_id),
    document_id: Number(p.document_id),
    amount_cents: Number(p.amount_cents || 0),
    method: p.method === 'ach' ? 'bank_transfer' : (p.method || 'other'),
    date: dateStr(p.received_on),
    received_on: dateStr(p.received_on),
    reference: p.reference || '',
    created_at: dtStr(p.created_at),
  }));
}

async function resolveApprovalPermissions(scope) {
  const role = String(scope?.role || '').toLowerCase();
  if (role === 'owner' || role === 'admin') {
    return { canView: true, canMoney: true, canDecide: true };
  }
  try {
    const team = await import('../field/team.js');
    if (typeof team.can === 'function') {
      const [canView, canEdit, canMoney] = await Promise.all([
        team.can(scope, 'properties.view'),
        team.can(scope, 'properties.edit'),
        team.can(scope, 'money.view'),
      ]);
      return { canView: Boolean(canView), canMoney: Boolean(canMoney), canDecide: Boolean(canEdit && canMoney) };
    }
  } catch {
    // Conservative fallback when team helper is unavailable.
  }
  return { canView: true, canMoney: false, canDecide: false };
}

function companyProfileKvKey(projectId) {
  return `ros.company_profile.project.${Number(projectId)}`;
}

// ---------------------------------------------------------------- factory

export function createRosStoreAdapter(scopeOrFn) {
  const resolve = typeof scopeOrFn === 'function'
    ? scopeOrFn
    : (projectId) => {
        if (projectId != null && typeof projectId !== 'object' && Number(projectId) !== Number(scopeOrFn?.projectId)) {
          throw Object.assign(new Error('Project not found'), { statusCode: 404 });
        }
        return { ...scopeOrFn };
      };
  const scopeFor = (args = {}) => resolve(args.projectId ?? args.project ?? args);

  const store = {
    ...serviceRecords(scopeFor),
    ...briefRecords(scopeFor),
    ...relatedReads(scopeFor, { contactShape, invoiceShape, displayJobRows, photoColumns, photoShape }),
    // ---------------------------------------------------------- reads

    async getTodayData(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return {};
      const project = await projectRow(scope);
      const photos = await photoFilterSql(scope, 'p');
      const today = businessDate();
      const [jobs, invoices, calls, events, drafts, jobBriefs, routineFindings] = await Promise.all([
        listJobRows(scope),
        listInvoiceRows(scope),
        listCallRows(scope),
        listEventRows(scope),
        q(`SELECT ${photoColumns} FROM field_photos p WHERE p.workspace_id=? AND p.project_id=? AND p.job_id IS NULL AND p.archived_at IS NULL AND p.deleted_at IS NULL${photos.sql} ORDER BY p.id DESC LIMIT 100`,
          [scope.workspaceId, scope.projectId, ...photos.args]),
        scope.canReadBriefs === false ? [] : dueBriefs(scope, today),
        // Standing routines feed the brief (R-01 finish, 2026-12-15): open
        // findings from va_routine_findings, only while FLOWS_ROUTINES is on;
        // fails soft to empty when the table is not there yet.
        (async () => {
          try {
            const { isRoutinesEnabled } = await import('../flows/routines.js');
            if (!isRoutinesEnabled(process.env)) return [];
            const rows = await q(
              `SELECT routine_key, check_key, severity, title FROM va_routine_findings
                WHERE workspace_id=? AND project_id=? AND status='open'
                ORDER BY (severity='warn') DESC, id DESC LIMIT 25`,
              [scope.workspaceId, scope.projectId]);
            return rows.map((r) => ({ project_id: scope.projectId, routine_key: r.routine_key, check_key: r.check_key, severity: r.severity, title: r.title }));
          } catch { return []; }
        })(),
      ]);
      // Tasks overhaul: open-task overdue/today counts for the Today KPI (fail-soft like routines above).
      const taskCounts = await (async () => {
        try {
          const row = await one(`SELECT SUM(t.due_at < ?) AS overdue, SUM(DATE(t.due_at) = ?) AS due_today
            FROM crm_tasks t WHERE t.workspace_id=? AND t.project_id=? AND t.completed_at IS NULL AND t.due_at IS NOT NULL AND t.parent_task_id IS NULL`,
            [`${today} 00:00:00`, today, scope.workspaceId, scope.projectId]);
          return { overdue: Number(row?.overdue || 0), today: Number(row?.due_today || 0) };
        } catch { return null; }
      })();
      return {
        project: project ? { id: Number(project.id), name: project.name } : { id: scope.projectId },
        jobs,
        appointments: events.filter((e) => e.date === today),
        invoices,
        calls,
        jobBriefs,
        routineFindings,
        taskCounts,
        unattachedDrafts: drafts.map(p => photoShape(p, scope)),
      };
    },

    // Keep a preview read-only. CRM's settings() creates a default row on first use.
    async getReviewContext(args = {}) {
      const scope = scopeFor(args);
      const ids = [scope.workspaceId, scope.projectId];
      await requireJobAccess(scope, args.jobId, 'Job not found');
      // A caller-supplied customer, address or consent is never evidence for a job.
      const [job, settings] = await Promise.all([
        one(`SELECT j.id,j.status,j.date_completed,j.description,p.name AS business,c.id AS contact_id,c.name,c.phone,c.email
             FROM field_jobs j JOIN projects p ON p.id=j.project_id AND p.workspace_id=j.workspace_id
             LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id
               AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.merged_into_id IS NULL
             WHERE j.workspace_id=? AND j.project_id=? AND j.id=? AND j.archived_at IS NULL AND j.deleted_at IS NULL`,
          [...ids, args.jobId]),
        one('SELECT review_url, review_links FROM crm_review_settings WHERE workspace_id=? AND project_id=?', ids),
      ]);
      if (!job) fail(404, 'Job not found');
      const contact = job.contact_id ? { id: job.contact_id, phone: job.phone, email: job.email } : null;
      const reviewUrl = settings?.review_url || readLinks(settings?.review_links)[0]?.url || '';
      const allowed = (channel, raw) => contact
        ? eligibility({ get: one }, scope, contact.id, channel, normalizeAddress(channel, raw))
        : 'No active contact on this job';
      const [smsBlocked, emailBlocked] = await Promise.all([allowed('sms', contact?.phone), allowed('email', contact?.email)]);
      return { reviewUrl, smsBlocked, emailBlocked, customerName: job.name, companyName: job.business,
        work: job.description, stage: stageOfLabel(job.status), completionRecorded: !!job.date_completed };
    },

    async getJobDetail(args = {}) {
      const scope = scopeFor(args);
      const jobId = Number(args.jobId ?? args.job_id);
      if (!scope.projectId || !jobId) return {};
      const detail = await fieldStore.readJob(scope, jobId);
      const [job] = await displayJobRows([detail.job], scope);
      const customer = detail.job.contact_id
        ? contactShape(await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [detail.job.contact_id, scope.workspaceId, scope.projectId]) || {})
        : {};
      const docs = scope.canMoney === false ? [] : await q(
        `SELECT d.*, c.name AS contact_name FROM crm_documents d
           LEFT JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
          WHERE d.workspace_id=? AND d.project_id=? AND d.field_job_id=? ORDER BY d.id DESC`,
        [scope.workspaceId, scope.projectId, jobId]);
      // F1/B10: Field A/R lines are invoices too. A job paid through Field A/R has no CRM
      // documents, and its detail page showed no invoice section while Money and the
      // customer page showed the invoice. Merge them in (source 'field_ar').
      const arInvoices = scope.canMoney === false ? [] : await q(
        `SELECT a.* FROM field_ar a WHERE a.workspace_id=? AND a.project_id=? AND a.job_id=? ORDER BY a.id DESC`,
        [scope.workspaceId, scope.projectId, jobId]).catch(() => []).then((rows) => rows.map((a) => {
          const total = Number(a.amount_cents || 0); const paid = Number(a.paid_cents || 0);
          return { id: Number(a.id), source: 'field_ar', can_record_crm_payment: false,
            project_id: Number(a.project_id), customer_id: detail.job.contact_id != null ? Number(detail.job.contact_id) : null,
            customer_name: detail.job.customer_name || '', job_code: detail.job.job_code || '',
            invoice_number: a.invoice_no || `A/R #${a.id}`, title: a.invoice_no || `A/R #${a.id}`,
            status: total - paid > 0 ? 'issued' : 'paid', total_cents: total, amount_cents: total,
            paid_cents: paid, balance_cents: total - paid, due_date: dateStr(a.due_date),
            issue_date: dateStr(a.invoice_date), field_job_id: Number(a.job_id),
            created_at: dtStr(a.created_at), updated_at: dtStr(a.updated_at) };
        }));
      // F1/B8: the job's draft invoice, with its lines, so the ROS invoice page can edit and
      // issue it natively instead of dead-ending into Classic.
      const draftDocRow = docs.find((d) => d.kind === 'invoice' && d.status === 'draft');
      const draftInvoice = draftDocRow && scope.canStartInvoice === true
        ? await crmReadDocument(scope, draftDocRow.id).then((v) => ({
            id: Number(v.id), number: v.number || null, title: v.title || '',
            total_cents: Number(v.total_cents || 0),
            lines: (v.lines || []).map((l) => ({ id: Number(l.id), description: l.description || '',
              quantity: Number(l.quantity_milli || 0) / 1000, unit_price_cents: Number(l.unit_price_cents || 0),
              line_total_cents: Number(l.line_total_cents || 0) })),
          })).catch(() => null)
        : null;
      const fieldEstimates = scope.canMoney === false ? [] : await listEstimates(scope, { job_id: jobId });
      const proposals = scope.canMoney === false ? [] : await q(
        `SELECT p.*, d.title AS doc_title, d.total_cents AS doc_total_cents FROM field_proposals p
           LEFT JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id AND d.project_id=p.project_id
          WHERE p.workspace_id=? AND p.project_id=? AND p.job_id=? AND p.deleted_at IS NULL ORDER BY p.id DESC`,
        [scope.workspaceId, scope.projectId, jobId]).catch(() => []);
      const [photos, materialRows, costRows, paymentRows] = await Promise.all([
        q(
          `SELECT ${photoColumns} FROM field_photos p WHERE p.workspace_id=? AND p.project_id=? AND p.job_id=? AND p.deleted_at IS NULL ORDER BY p.id DESC LIMIT 200`,
          [scope.workspaceId, scope.projectId, jobId]
        ),
        q(
          `SELECT l.id, l.order_id, l.name, l.qty, l.unit, l.supplier, o.status AS order_status
             FROM field_material_order_lines l
             JOIN field_material_orders o ON o.id=l.order_id AND o.workspace_id=l.workspace_id
            WHERE o.workspace_id=? AND o.project_id=? AND o.job_id=?
            ORDER BY o.id ASC, l.position ASC, l.id ASC LIMIT 300`,
          [scope.workspaceId, scope.projectId, jobId]
        ).catch(() => []),
        scope.canMoney === false
          ? []
          : q(
              `SELECT * FROM field_costs WHERE workspace_id=? AND project_id=? AND job_id=? ORDER BY id DESC LIMIT 300`,
              [scope.workspaceId, scope.projectId, jobId]
            ).catch(() => []),
        scope.canMoney === false
          ? []
          : q(
              `SELECT p.* FROM crm_manual_payments p
                 JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id AND d.project_id=p.project_id
                WHERE p.workspace_id=? AND p.project_id=? AND d.field_job_id=? AND p.reversed_at IS NULL
                ORDER BY p.received_on DESC, p.id DESC LIMIT 200`,
              [scope.workspaceId, scope.projectId, jobId]
            ).catch(() => []),
      ]);
      const materials = materialRows.map((m) => ({
        id: Number(m.id),
        order_id: Number(m.order_id),
        item: m.name || '',
        name: m.name || '',
        qty: Number(m.qty ?? 1),
        unit: m.unit || 'each',
        supplier: m.supplier || '',
        ordered: ['ordered', 'received', 'delivered'].includes(String(m.order_status || '').toLowerCase()),
      }));
      const costs = costRows.map((c) => {
        const mat = Number(c.materials_cents || 0);
        const emp = Number(c.employee_labor_cents || 0);
        const sub = Number(c.sub_labor_cents || 0);
        const total = mat + emp + sub;
        const category = emp > 0 && mat === 0 && sub === 0
          ? 'labor'
          : (sub > 0 && mat === 0 && emp === 0 ? 'subcontractor' : 'materials');
        return {
          id: Number(c.id),
          job_id: Number(c.job_id),
          project_id: Number(c.project_id),
          category,
          materials_cents: mat,
          labor_cents: emp,
          sub_cents: sub,
          other_cents: 0,
          amount_cents: total,
          vendor: c.materials_text || 'Cost entry',
          materials_text: c.materials_text || '',
          cost_date: dateStr(c.cost_date),
          created_at: dtStr(c.created_at),
        };
      });
      const payments = paymentRows.map((p) => ({
        id: Number(p.id),
        document_id: Number(p.document_id),
        amount_cents: Number(p.amount_cents || 0),
        method: p.method === 'ach' ? 'bank_transfer' : (p.method || 'other'),
        date: dateStr(p.received_on),
        received_on: dateStr(p.received_on),
        reference: p.reference || '',
      }));
      // F1/B2: the job's notebook notes ride the same detail payload (same notebook the
      // Classic Notes tab writes), so ROS shows them on the job instead of siloing them.
      const notebookNotes = await jobNotebookNotes({ workspaceId: scope.workspaceId, userId: scope.userId,
        projectId: scope.projectId, jobId, restricted: scope.canMoney === false, limit: 5 }).catch(() => ({ notes: [], total: 0 }));
      // F1/B18: calls linked to this job (crm_call_logs.job_id, migration 894).
      const jobCalls = await q(
        `SELECT l.id, l.direction, l.duration_sec, l.note, l.called_at, c.name AS contact_name, d.label AS disposition
           FROM crm_call_logs l JOIN crm_contacts c ON c.id=l.contact_id AND c.workspace_id=l.workspace_id
           LEFT JOIN crm_call_dispositions d ON d.id=l.disposition_id AND d.workspace_id=l.workspace_id
          WHERE l.workspace_id=? AND l.project_id=? AND l.job_id=? ORDER BY l.called_at DESC, l.id DESC LIMIT 20`,
        [scope.workspaceId, scope.projectId, jobId]).catch(() => []);
      return {
        job_calls: jobCalls.map((c) => ({ id: Number(c.id), direction: c.direction, note: c.note || '',
          contact_name: c.contact_name || '', disposition: c.disposition || '', called_at: dtStr(c.called_at) })),
        notebook_notes: notebookNotes,
        canMoney: scope.canMoney !== false,
        job: { ...job, has_recorded_payments: docs.some((d) => d.kind === 'invoice' && Number(d.paid_cents || 0) > 0) || arInvoices.some((a) => Number(a.paid_cents || 0) > 0) },
        customer,
        estimates: [
          ...docs.filter(d => d.kind === 'estimate').map(d => ({ ...invoiceShape(d), source: 'crm' })),
          ...fieldEstimates.map(e => ({ id: e.id, source: 'field', title: e.name, status: e.status,
            amount_cents: e.totals?.rcv_cents ?? null })),
        ],
        proposals: proposals.map((p) => ({
          id: Number(p.id),
          sections: p.sections ?? null, // Proposal Designer: the ROS proposal page lists the proposal's real pages, not the defaults
          measure_totals: p.measure_totals ?? null,
          title: p.doc_title || p.cover_title || p.template_name || 'Proposal',
          status: p.status || 'draft',
          amount_cents: p.chosen_option && p.doc_total_cents != null ? Number(p.doc_total_cents) : null,
          doc_total_cents: p.doc_total_cents != null ? Number(p.doc_total_cents) : null,
          preview_href: `/field/proposal/${Number(p.id)}/preview?project=${scope.projectId}`,
        })),
        draft_invoice_id: scope.canStartInvoice === true
          ? docs.find(d => d.kind === 'invoice' && d.status === 'draft')?.id ?? null : null,
        invoices: [...docs.filter((d) => d.kind === 'invoice' && !['draft','void','canceled','cancelled'].includes(d.status)).map(invoiceShape), ...arInvoices],
        draft_invoice: draftInvoice,
        materials,
        costs,
        payments,
        photos: photos.map(p => photoShape(p, scope)),
        notes: (detail.log || []).filter((l) => l.kind === 'note').map((l) => ({ id: Number(l.id), body: scope.canMoney === false ? maskMoneyText(l.said) : l.said || '', kind: l.kind || '', created_at: dtStr(l.created_at) })),
      };
    },

    async listJobs(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return [];
      return listJobRows(scope, args.search);
    },

    async getScheduleData(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return {};
      const [events, jobs] = await Promise.all([listEventRows(scope, args.date), listJobRows(scope)]);
      return { events, jobs };
    },

    async listScheduleEvents(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return [];
      return listEventRows(scope, args.date);
    },

    async getCustomersData(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return {};
      return store.customerRows(args);
    },


    // F1/B9: the ROS Notes page — the signed-in user's personal notebook (the same native
    // notebook the Classic Notes app writes), newest first.
    async getNotesData(args = {}) {
      const scope = scopeFor(args);
      const { nativeNotes } = await import('../integrations/rankhub-notes.js');
      const { data } = await nativeNotes({ workspaceId: scope.workspaceId, userId: scope.userId,
        restricted: scope.canMoney === false, method: 'GET', query: { limit: '30' } });
      return { notes: (data?.notes || []).map((n) => ({ id: n.id, title: n.title || '', body: String(n.body || '').slice(0, 280),
        updated_at: n.updated || n.created || null, pinned: !!n.pinned })), total: Number(data?.total || 0) };
    },

    async getCallsData(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return {};
      const [calls, messages] = await Promise.all([listCallRows(scope), conversationList(scope)]);
      const jobs = await listJobRows(scope).catch(() => []); // F1/B18: job picker for the log form
      return { calls, messages, jobs };

    },

    async getCaptureData(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return {};
      const photos = await photoFilterSql(scope, 'p');
      const [drafts, recent, jobs] = await Promise.all([
        q(`SELECT ${photoColumns} FROM field_photos p WHERE p.workspace_id=? AND p.project_id=? AND p.job_id IS NULL AND p.archived_at IS NULL AND p.deleted_at IS NULL${photos.sql} ORDER BY p.id DESC LIMIT 100`,
          [scope.workspaceId, scope.projectId, ...photos.args]),
        q(`SELECT ${photoColumns}, j.job_code, j.job_name FROM field_photos p
             JOIN field_jobs j ON j.id=p.job_id AND j.workspace_id=p.workspace_id AND j.project_id=p.project_id AND j.deleted_at IS NULL
            WHERE p.workspace_id=? AND p.project_id=? AND p.job_id IS NOT NULL AND p.archived_at IS NULL AND p.deleted_at IS NULL${photos.sql} ORDER BY p.id DESC LIMIT 24`,
          [scope.workspaceId, scope.projectId, ...photos.args]),
        listJobRows(scope),
      ]);
      return {
        drafts: drafts.map(p => photoShape(p, scope)),
        recentPhotos: recent.map((p) => ({ ...photoShape(p, scope), job_title: p.job_name || p.job_code || '' })),
        jobs,
      };
    },

    async getMoneyData(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return {};
      const [invoices, payments, companyExpenses, jobCosts, acct] = await Promise.all([
        listInvoiceRows(scope, 'invoice', args.jobId),
        listPaymentRows(scope),
        q('SELECT * FROM field_company_expenses WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 300',
          [scope.workspaceId, scope.projectId]),
        q('SELECT * FROM field_costs WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 300',
          [scope.workspaceId, scope.projectId]),
        one('SELECT COUNT(*) AS n FROM books_accounts WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]).catch(() => ({ n: 0 })),
      ]);
      const expenses = [
        ...companyExpenses.map((e) => ({
          id: Number(e.id), project_id: Number(e.project_id),
          amount_cents: Number(e.amount_cents || 0), date: dateStr(e.invoice_date),
          note: e.supplier || e.payee || '', created_at: dtStr(e.created_at),
        })),
        ...jobCosts.map((c) => ({
          id: Number(c.id), project_id: Number(c.project_id),
          amount_cents: Number(c.materials_cents || 0) + Number(c.sub_labor_cents || 0) + Number(c.employee_labor_cents || 0),
          date: dateStr(c.cost_date), note: c.materials_text || '', created_at: dtStr(c.created_at),
        })),
      ];
      const accountCount = Number(acct?.n || 0);
      return { invoices, payments, expenses, hasAccounts: accountCount > 0, accountCount };
    },

    async listPayments(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return [];
      return listPaymentRows(scope);
    },

    async getGrowData() {
      return { advancedTools: [] };
    },

    async getAskData(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return {};
      const qs = `?project=${encodeURIComponent(String(scope.projectId))}`;
      const [jobs, contacts, invoices] = await Promise.all([
        listJobRows(scope), listContactRows(scope), listInvoiceRows(scope),
      ]);
      const tools = [
        { name: 'Sketch Pro & Roof Measure', plain_label: 'Sketch Pro (Measure & Takeoff)', keywords: ['sketch', 'pro', 'measure', 'roof', 'takeoff', 'draw', 'estimate'], href: `/field/measure?shell=ros&project=${encodeURIComponent(String(scope.projectId))}` },
        { name: 'Unpaid Invoices & Money Owed', plain_label: 'Unpaid Invoices', keywords: ['who owes me', 'unpaid', 'invoice', 'money', 'payment', 'ar'], href: `/ros/money/invoices${qs}` },
        { name: 'Money & Books', plain_label: 'Money & Books', keywords: ['money', 'books', 'profit', 'costs', 'expenses', 'receipts'], href: `/ros/money${qs}` },
        { name: 'Calls & Texts', plain_label: 'Calls & Texts', keywords: ['who called', 'phone', 'call', 'log', 'callback', 'messages', 'text'], href: `/ros/calls${qs}` },
        { name: 'Jobs Board', plain_label: 'Jobs Board', keywords: ['jobs', 'board', 'roof', 'gutters', 'estimates', 'proposals', 'bids'], href: `/ros/jobs${qs}` },
        { name: 'Schedule & Dispatch', plain_label: 'Schedule & Dispatch', keywords: ['schedule', 'calendar', 'dispatch', 'crew', 'date', 'weather'], href: `/ros/schedule${qs}` },
        { name: 'Capture & Unattached Photos', plain_label: 'Capture & Photos', keywords: ['photos', 'camera', 'capture', 'unattached', 'drafts', 'scans'], href: `/ros/capture${qs}` },
        { name: 'Mileage Log', plain_label: 'Mileage Log', keywords: ['mileage', 'miles', 'driving', 'tax', 'deduction', 'trips'], href: `/ros/money/mileage${qs}` },
        { name: 'Customers & Reminders', plain_label: 'Customers & Check-In Reminders', keywords: ['customers', 'contacts', 'recurring', 'plans', 'reminders'], href: `/ros/customers${qs}` },
        { name: 'Business & Branding Settings', plain_label: 'Business & Branding Settings', keywords: ['settings', 'company', 'logo', 'phone', 'branding'], href: `/ros/settings/company${qs}` },
      ];
      return { jobs, contacts, invoices, tools };
    },

    async getCompanyProfile(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return null;
      const project = await projectRow(scope);
      const profileKey = companyProfileKvKey(scope.projectId);
      const logoKey = projectBrandKey(scope.projectId, 'logo');
      const colorKey = projectBrandKey(scope.projectId, 'color');
      const kvRows = await q(
        'SELECT k, v FROM field_workspace_kv WHERE workspace_id=? AND k IN (?,?,?)',
        [scope.workspaceId, profileKey, logoKey, colorKey]
      ).catch(() => []);
      const kvMap = new Map((kvRows || []).map((r) => [String(r.k), r.v != null ? String(r.v) : '']));
      let parsed = {};
      const rawJson = kvMap.get(profileKey);
      if (rawJson) {
        try {
          parsed = JSON.parse(rawJson) || {};
        } catch {
          parsed = {};
        }
      }
      const rawBrandKey = String(project?.brand_key || parsed.brand_key || 'default').toLowerCase();
      const brandKey = APPROVED_BRAND_KEYS.has(rawBrandKey) ? rawBrandKey : 'default';
      const paletteKey = Object.prototype.hasOwnProperty.call(BRAND_PALETTES, brandKey) ? brandKey : 'default';
      const logoDataUrl = kvMap.get(logoKey) || null;
      return {
        project_id: Number(scope.projectId),
        name: project?.name || '',
        company_name: project?.name || '',
        phone: String(parsed.phone || ''),
        email: String(parsed.email || ''),
        address: String(parsed.address || ''),
        brand_key: brandKey,
        has_logo: Boolean(logoDataUrl),
        logo_data_url: logoDataUrl,
        primary_color: kvMap.get(colorKey) || BRAND_PALETTES[paletteKey].primary,
      };
    },

    async getSettingsData(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return {};
      // Migration 926: `projects` is the business list (hidden projects filtered out — that list
      // feeds the ROS business picker and the shell switcher); `allProjects` keeps every project
      // with its hidden flag for the Settings manager, where a hidden business is unhidden again.
      // The active project itself resolves by id either way (projectRow), hidden or not. The
      // catch chain mirrors the brand_key fallback: a schema older than 926 lists everything.
      const [project, allProjects, companyProfile] = await Promise.all([
        projectRow(scope),
        q('SELECT id, name, brand_key, hidden FROM projects WHERE workspace_id=? ORDER BY id', [scope.workspaceId])
          .catch(() => q('SELECT id, name, brand_key FROM projects WHERE workspace_id=? ORDER BY id', [scope.workspaceId]))
          .catch(() => q('SELECT id, name FROM projects WHERE workspace_id=? ORDER BY id', [scope.workspaceId])),
        store.getCompanyProfile({ projectId: scope.projectId }),
      ]);
      const brandKey = project?.brand_key || companyProfile?.brand_key || 'default';
      const shaped = allProjects.map((p) => ({
        id: Number(p.id),
        name: p.name,
        brand_key: p.brand_key || 'default',
        hidden: Number(p.hidden) === 1,
      }));
      return {
        project: project
          ? {
              id: Number(project.id),
              name: project.name,
              brand_key: brandKey,
              phone: companyProfile?.phone || '',
              email: companyProfile?.email || '',
              address: companyProfile?.address || '',
            }
          : { id: scope.projectId, brand_key: brandKey },
        projects: shaped.filter((p) => !p.hidden),
        allProjects: shaped,
        companyProfile: companyProfile || { project_id: scope.projectId, brand_key: brandKey },
      };
    },

    // Migration 926: hide/unhide any project of the workspace from the ROS Settings manager.
    // Hiding is a list-display change only — the target stays addressable by id everywhere.
    async setProjectHidden(payload = {}) {
      const scope = scopeFor(payload);
      const target = Number(payload.targetProjectId ?? payload.target ?? 0);
      if (!target) throw Object.assign(new Error('Project not found'), { statusCode: 404 });
      const r = await q('UPDATE projects SET hidden=? WHERE id=? AND workspace_id=?',
        [payload.hidden ? 1 : 0, target, scope.workspaceId]);
      if (!r.affectedRows) throw Object.assign(new Error('Project not found'), { statusCode: 404 });
      return { project: target, hidden: !!payload.hidden };
    },

    async getPortalJobData(args = {}) {
      const scope = scopeFor(args);
      const jobId = Number(args.jobId ?? args.job_id);
      if (!scope.projectId || !jobId) return {};
      const detail = await fieldStore.readJob(scope, jobId);
      const project = await projectRow(scope);
      const contact = detail.job.contact_id
        ? await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [detail.job.contact_id, scope.workspaceId, scope.projectId])
        : null;
      const docs = await q(
        `SELECT d.*, c.name AS contact_name FROM crm_documents d
           LEFT JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
          WHERE d.workspace_id=? AND d.project_id=? AND d.field_job_id=? AND d.kind='invoice' ORDER BY d.id DESC`,
        [scope.workspaceId, scope.projectId, jobId]);
      return {
        project: project ? { id: Number(project.id), name: project.name } : { id: scope.projectId },
        companyProfile: { name: project?.name || '' },
        customer: contact ? contactShape(contact) : {},
        job: jobShape(detail.job, scope),
        invoices: docs.map(invoiceShape),
      };
    },

    async getJobPhotoReportData(args = {}) {
      const scope = scopeFor(args);
      const jobId = Number(args.jobId ?? args.job_id);
      if (!scope.projectId || !jobId) return {};
      const detail = await fieldStore.readJob(scope, jobId);
      const project = await projectRow(scope);
      const photos = await q(
        `SELECT ${photoColumns} FROM field_photos p WHERE p.workspace_id=? AND p.project_id=? AND p.job_id=? AND p.deleted_at IS NULL ORDER BY p.id LIMIT 300`,
        [scope.workspaceId, scope.projectId, jobId]);
      return {
        project: project ? { id: Number(project.id), name: project.name } : { id: scope.projectId },
        companyProfile: { name: project?.name || '' },
        job: jobShape(detail.job, scope),
        photos: photos.map(p => photoShape(p, scope)),
      };
    },

    async getPmPropertiesData(args = {}) {
      const scope = scopeFor(args);
      return scope.projectId ? propertyWork(scope) : {};
    },

    async getFollowUpJobsData(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return {};
      const project = await projectRow(scope);
      return { jobs: await listJobRows(scope), companyName: project?.name || '' };
    },

    async getTaxPackData(projectId, taxYear) {
      const scope = resolve(projectId);
      if (!scope.projectId) return {};
      const yr = String(taxYear || new Date().getFullYear());
      if (!/^\d{4}$/.test(yr) || Number(yr) < 2000 || Number(yr) > 2100) {
        throw Object.assign(new Error('Choose a year from 2000 through 2100.'), { statusCode: 400 });
      }
      const period = [scope.workspaceId, scope.projectId, `${yr}-01-01`, `${yr}-12-31`];
      const project = await projectRow(scope);
      const [paidDocs, companyExpenses, apRows, mileage] = await Promise.all([
        // Payments and negative reversals have their own dates. A later invoice edit or final
        // installment must never move an earlier receipt to another reporting year.
        q(`SELECT p.project_id, p.document_id, SUM(p.amount_cents) AS amount_cents, MAX(p.received_on) AS received_on
          FROM crm_manual_payments p JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id AND d.project_id=p.project_id
          WHERE p.workspace_id=? AND p.project_id=? AND p.received_on BETWEEN ? AND ? AND d.kind='invoice'
          GROUP BY p.project_id, p.document_id HAVING SUM(p.amount_cents) <> 0`, period),
        q('SELECT * FROM field_company_expenses WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]),
        q('SELECT * FROM field_ap WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]),
        q('SELECT * FROM books_mileage WHERE workspace_id=? AND project_id=? AND trip_on BETWEEN ? AND ? AND business=1 ORDER BY trip_on DESC, id DESC', period),
      ]);
      const inYear = (d) => !d || String(d).startsWith(yr);
      return {
        companyName: project?.name || '',
        paidInvoices: paidDocs.map((d) => ({
          project_id: Number(d.project_id), amount_cents: Number(d.amount_cents), paid_at: dateStr(d.received_on),
        })),
        expenses: [
          ...companyExpenses.map((e) => ({ project_id: Number(e.project_id), amount_cents: Number(e.amount_cents || 0), date: dateStr(e.invoice_date), created_at: dtStr(e.created_at) })),
          ...apRows.filter((a) => a.vendor_id == null).map((a) => ({ project_id: Number(a.project_id), amount_cents: Number(a.amount_cents || 0), date: dateStr(a.invoice_date), created_at: dtStr(a.created_at) })),
        ].filter((e) => inYear(e.date || e.created_at)),
        subPayouts: apRows.filter((a) => a.vendor_id != null && Number(a.paid_cents) > 0).map((a) => ({
          project_id: Number(a.project_id),
          amount_cents: Number(a.paid_cents),
          date: dateStr(a.paid_at || a.invoice_date), created_at: dtStr(a.created_at),
        })),
        mileageLogs: mileage.map((m) => ({
          id: Number(m.id),
          project_id: Number(m.project_id),
          job_id: m.job_id != null ? Number(m.job_id) : null,
          miles: Number(m.miles_tenths || 0) / 10,
          deduction_cents: Number(m.rate_id) > 0 && m.deduction_cents != null ? Number(m.deduction_cents) : null,
          trip_on: dateStr(m.trip_on),
          date: dateStr(m.trip_on),
          from_place: m.from_text || '',
          from_text: m.from_text || '',
          to_place: m.to_text || '',
          to_text: m.to_text || '',
          note: m.purpose || '',
          purpose: m.purpose || '',
          created_at: dtStr(m.created_at),
        })),
        mileageRateCents: null,
      };
    },

    async getCompletionData(projectId, jobId) {
      const scope = resolve(projectId);
      const id = Number(jobId);
      if (!scope.projectId || !id) return {};
      const detail = await fieldStore.readJob(scope, id);
      const project = await projectRow(scope);
      const contact = detail.job.contact_id
        ? await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [detail.job.contact_id, scope.workspaceId, scope.projectId])
        : null;
      const items = (detail.checklists || []).flatMap((c) => (c.items || []).map((i) => ({
        id: Number(i.id),
        phase: c.name || 'job',
        label: i.text || '',
        text: i.text || '',
        done: !!Number(i.done || 0),
      })));
      return {
        company: { name: project?.name || '' },
        job: jobShape(detail.job, scope),
        customer: contact ? contactShape(contact) : {},
        warrantyTerms: '',
        completedDate: dateStr(detail.job.date_completed) || '',
        checklist: items,
        completedItems: items,
      };
    },

    async get1099Data(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return {};
      const [vendors, payouts] = await Promise.all([
        q('SELECT * FROM books_vendors WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id', [scope.workspaceId, scope.projectId]),
        q('SELECT * FROM field_ap WHERE workspace_id=? AND project_id=? AND vendor_id IS NOT NULL AND paid_cents > 0', [scope.workspaceId, scope.projectId]),
      ]);
      return {
        vendors: vendors.map((v) => ({
          id: Number(v.id), project_id: Number(v.project_id), name: v.name || v.company || '',
          phone: v.phone || '', has_w9: !!v.w9_document_id, track_1099: !!Number(v.track_1099 || 0),
        })),
        payouts: payouts.map((a) => ({
          id: Number(a.id), project_id: Number(a.project_id), vendor_id: Number(a.vendor_id),
          amount_cents: Number(a.paid_cents || 0), date: dateStr(a.paid_at), created_at: dtStr(a.created_at),
        })),
      };
    },

    async listOwnerApprovals(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return [];
      const rows = await pmListApprovals(scope, {status:'pending'});
      return rows.map((a) => ({
        id: a.id, project_id: scope.projectId, work_order_id: a.work_order_id, job_id: a.job_id,
        title: [a.property_name, a.wo_title].filter(Boolean).join(' · ') || 'Owner approval',
        amount_cents: a.amount_cents, status: a.status,
      }));
    },

    async listTimecardEntries(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return [];
      const own = scope.canManageTeam !== true;
      const jobs = await jobFilterSql(scope, 't.job_id');
      const rows = await q(
        `SELECT t.*, w.name AS worker_name FROM field_time_entries t
           JOIN field_workers w ON w.id=t.worker_id AND w.workspace_id=t.workspace_id AND w.project_id=t.project_id
          WHERE t.workspace_id=? AND t.project_id=?${own ? ' AND w.user_id=?' : ''}${jobs.sql}
          ORDER BY t.started_at DESC, t.id DESC LIMIT 500`,
        [scope.workspaceId, scope.projectId, ...(own ? [scope.userId] : []), ...jobs.args]);
      return rows.map((t) => ({
        id: Number(t.id), project_id: Number(t.project_id),
        job_id: t.job_id != null ? Number(t.job_id) : null,
        worker_name: t.worker_name || '',
        clock_in: dtStr(t.started_at), clock_out: dtStr(t.ended_at), minutes: t.minutes,
        note: t.note || '',
      }));
    },

    async listActiveWorkers(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return [];
      const rows = await q(
        'SELECT id, name, user_id FROM field_workers WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY name, id LIMIT 200',
        [scope.workspaceId, scope.projectId]);
      return rows.map((w) => ({
        id: Number(w.id),
        name: w.name || '',
        user_id: w.user_id != null ? Number(w.user_id) : null,
      }));
    },

    async listEquipment(args = {}) {
      const scope = scopeFor(args);
      if (!scope.projectId) return [];
      const rows = await q(
        'SELECT * FROM field_facility_assets WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY id',
        [scope.workspaceId, scope.projectId]);
      return rows.map((a) => ({
        id: Number(a.id), project_id: Number(a.project_id), name: a.name || '',
        kind: a.category || '', assigned_to: a.location || '',
        next_service_date: null, note: a.notes || '',
      }));
    },




    // ---------------------------------------------------------- writes

    async setJobStarred(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id);
      const starred = payload.starred ? 1 : 0;
      await q('UPDATE field_jobs SET starred=? WHERE id=? AND workspace_id=? AND project_id=?',
        [starred, jobId, scope.workspaceId, scope.projectId]);
      return { job_id: jobId, project: scope.projectId, starred: !!starred };
    },

    async addJobNote(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id);
      const row = await crmTx(async (db) => {
        await fieldStore.writeLog(db, scope, jobId, 'note', payload.body);
        return db.get('SELECT * FROM field_log WHERE workspace_id=? AND project_id=? AND job_id=? AND kind=? ORDER BY id DESC LIMIT 1',
          [scope.workspaceId, scope.projectId, jobId, 'note']);
      });
      return { id: row ? Number(row.id) : null, job_id: jobId, project: scope.projectId, body: payload.body, created_at: row ? dtStr(row.created_at) : null };
    },

    async advanceJobStage({ jobId, projectId, currentStage, nextStage } = {}) {
      const scope = resolve(projectId);
      const label = labelForStage(nextStage);
      if (!label) throw new Error(`Unknown ROS stage: ${nextStage}`);
      const detail = await fieldStore.readJob(scope, Number(jobId));
      const actual = stageOfLabel(detail.job.status);
      if ((currentStage && currentStage !== actual) || getNextJobStep(actual).next_stage !== nextStage ||
          ['paid', 'scheduled'].includes(nextStage)) fail(409, 'Refresh the job and check its current stage.');
      const moved = await fieldStore.moveJob(scope, {
        job_id: Number(jobId), status: label, expected_status: detail.job.status,
      });
      return jobShape(moved, scope);
    },

    // Free status move for the ROS Jobs screens (peek + job page switcher):
    // any canonical board status, guarded by the status the caller saw.
    async setJobStatus(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id);
      const label = String(payload.status || '').trim();
      if (!fieldStore.STATUSES.includes(label)) fail(400, `Unknown job status: ${label || '(blank)'}`);
      const detail = await fieldStore.readJob(scope, jobId);
      if (!detail?.job) fail(404, 'Job not found');
      const current = detail.job.status || '';
      const expected = String(payload.expected_status || '').trim();
      if (expected && expected !== current) {
        fail(409, `This job was just moved to ${current || 'a new status'}. Refresh and try again.`);
      }
      if (label === current) return jobShape(detail.job, scope);
      const moved = await fieldStore.moveJob(scope, {
        job_id: jobId, status: label, expected_status: current,
      });
      return jobShape(moved, scope);
    },

    // Move to trash for the ROS job screens (Dec 20, 2026): the same jobs-org trashJob the job
    // page uses — paid jobs refuse with a 409, an open turnover refuses, the Job Log keeps the line.
    async trashJob(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id);
      const org = await import('../field/jobs-org.js');
      const out = await org.trashJob(scope, { job_id: jobId });
      return { job_id: Number(out.id), project: scope.projectId, trashed: true };
    },

    // Archive for the ROS job screens: the same field.archiveJob the job page uses.
    async archiveJob(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id);
      const out = await fieldStore.archiveJob(scope, { job_id: jobId });
      return { job_id: Number(out?.id ?? jobId), project: scope.projectId, archived: true };
    },

    // Restore from the archive (Dec 20, 2026): the same jobs-org unarchiveJob the Classic
    // Archived page restores through — bulk Archive is no longer one-way.
    async unarchiveJob(payload = {}) {
      const scope = scopeFor(payload);
      const org = await import('../field/jobs-org.js');
      const out = await org.unarchiveJob(scope, { job_id: Number(payload.job_id) });
      return { job_id: Number(payload.job_id), project: scope.projectId, unarchived: !!out?.unarchived };
    },

    // Change customer for the ROS job screens: field.changeCustomer (target required, same
    // person refused, audit note written, job code unchanged).
    async changeJobCustomer(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id);
      const updated = await fieldStore.changeCustomer(scope, {
        job_id: jobId,
        revision: payload.revision,
        contact_id: payload.contact_id || undefined,
        customer_name: payload.customer_name || undefined,
        customer_phone: payload.customer_phone || undefined,
        customer_email: payload.customer_email || undefined,
        customer_address: payload.customer_address || undefined,
      });
      const after = await fieldStore.readJob(scope, jobId);
      return { job_id: jobId, project: scope.projectId, contact_id: updated.contact_id != null ? Number(updated.contact_id) : null, customer_name: after?.job?.customer_name || '' };
    },

    // Customer search for the ROS change-customer picker: the job page's own search.
    async searchJobCustomers(payload = {}) {
      const scope = scopeFor(payload);
      return fieldStore.searchJobCustomers(scope, payload.q || '');
    },

    async assignJobSchedule(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id);
      const event = parseEventInput({
        type: 'other', job_id: jobId, start_date: payload.date, start_time: payload.start_time || '08:00',
        end_time: payload.end_time || '12:00', title: payload.crew_note ? ('Scheduled job — ' + payload.crew_note).slice(0, 160) : 'Scheduled job',
      });
      const start = new Date(event.start_at);
      const end = new Date(event.end_at);
      return txRetry(async (db) => {
        const key = [scope.workspaceId, scope.projectId, jobId];
        const job = await db.get(`SELECT id,status FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=?
          AND archived_at IS NULL AND deleted_at IS NULL FOR UPDATE`, key);
        if (!job) fail(404, 'Job not found');
        await requireJobAccess(scope, job.id, 'Job not found', db);
        const prior = await db.get(`SELECT * FROM field_calendar_events WHERE workspace_id=? AND project_id=? AND job_id=?
          AND type='other' AND start_at=? AND end_at=? AND title=? FOR UPDATE`, [...key, start, end, event.title]);
        if (prior) return eventShape(prior, null);
        const result = await db.run(
          `INSERT INTO field_calendar_events (workspace_id, project_id, created_by, type, title, description, location, job_id, all_day, start_at, end_at, tz, repeat_rule, repeat_until, invitees)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [scope.workspaceId, scope.projectId, scope.userId, event.type, event.title, payload.crew_note || '', '', jobId, 0,
            start, end, event.tz, 'none', null, null]);
        if (stageOfLabel(job.status) === 'approved') {
          await fieldStore.moveJobIn(db, scope, { job_id: jobId, expected_status: job.status, status: labelForStage('scheduled') });
          await db.run('UPDATE field_jobs SET date_build_start=? WHERE workspace_id=? AND project_id=? AND id=?', [event.start_date, ...key]);
        }
        const row = await db.get('SELECT * FROM field_calendar_events WHERE workspace_id=? AND project_id=? AND id=?',
          [scope.workspaceId, scope.projectId, result.insertId]);
        return eventShape(row, null);
      });
    },

    async createCustomer(payload = {}) {
      const scope = scopeFor(payload);
      const contact = await createContactFull(scope, {
        name: payload.name, phone: payload.phone || '', email: payload.email || '',
        address_line1: payload.address || '', description: payload.notes || '',
      });
      return contactShape(contact);
    },

    async createQuickLead(payload = {}) {
      const scope = scopeFor(payload);
      const job = await fieldStore.createJobTx(scope, {
        customer_name: payload.customer_name, customer_phone: payload.phone || '',
        address: payload.address || '', description: payload.title || '',
        lead_source: payload.source || '', status: 'Needs Bid',
      });
      return jobShape(job, scope);
    },

    async createQuickWorkOrder(payload = {}) {
      return createPropertyDraft(scopeFor(payload), payload);
    },

    async convertCallToJob(payload = {}) {
      const scope = scopeFor(payload);
      const key = [scope.workspaceId, scope.projectId, Number(payload.call_id)];
      return txRetry(async (db) => {
        // Lock the originating call first. A second tap waits for the link
        // and then reopens the first job instead of creating another one.
        const call = await db.get(`SELECT l.contact_id FROM crm_call_logs l
          JOIN crm_contacts c ON c.id=l.contact_id AND c.workspace_id=l.workspace_id AND c.project_id=l.project_id
          WHERE l.workspace_id=? AND l.project_id=? AND l.id=? AND c.deleted_at IS NULL AND c.archived_at IS NULL
          AND c.merged_into_id IS NULL FOR UPDATE`, key);
        if (!call) fail(404, 'Call not found');
        const link = await db.get('SELECT job_id FROM ros_call_jobs WHERE workspace_id=? AND project_id=? AND call_id=? FOR UPDATE', key);
        if (link) {
          await requireJobAccess(scope, link.job_id, 'Job not found', db);
          const job = await db.get(`SELECT * FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=?
            AND deleted_at IS NULL AND archived_at IS NULL FOR UPDATE`, [scope.workspaceId, scope.projectId, link.job_id]);
          if (!job) fail(409, 'The linked job is no longer active. Check the job board.');
          return jobShape(job, scope);
        }
        const job = await fieldStore.createJob(db, scope, {
          contact_id: call.contact_id, address: payload.address || '', description: payload.title || '', status: 'Needs Bid',
        });
        await db.run('INSERT INTO ros_call_jobs (workspace_id,project_id,call_id,job_id,created_by) VALUES (?,?,?,?,?)',
          [...key, job.id, scope.userId]);
        return jobShape(job, scope);
      });
    },

    async attachDraftToJob(payload = {}) {
      const scope = scopeFor(payload);
      const saved = await filePhotoDraft(scope, { id: payload.draft_id, job_id: payload.job_id });
      return { draft_id: Number(saved.id), job_id: Number(saved.job_id), project: scope.projectId };
    },

    async recordPayment(payload = {}) {
      const scope = scopeFor(payload);
      const method = { bank_transfer: 'ach' }[payload.method] || payload.method || 'check';
      const requestKey = payload.request_id ?? randomUUID();
      const out = await crmRecordPayment(scope, {
        document_id: Number(payload.invoice_id),
        amount: dollars(payload.amount_cents),
        method,
        reference: payload.note || '',
        request_key: requestKey,
      });
      if (out.replay) {
        const prior = await one(`SELECT amount_cents, method, reference, reversed_at FROM crm_manual_payments
          WHERE workspace_id=? AND project_id=? AND document_id=? AND request_key=?`,
        [scope.workspaceId, scope.projectId, payload.invoice_id, requestKey]);
        if (prior?.reversed_at) fail(409, 'This receipt has already been reversed.');
        if (!prior || Number(prior.amount_cents) !== payload.amount_cents || prior.method !== method ||
            (prior.reference || '') !== (payload.note || '').trim()) fail(409, 'This receipt already has a different payment.');
      }
      return { id: Number(payload.invoice_id), replay: !!out.replay, status: out.status, paid_cents: out.paid_cents, amount_cents: Number(payload.amount_cents), method: payload.method };
    },

    // Start invoice (owner ask, Dec 14): create the job's draft invoice
    // document, or return the one it already has. The ROS job Invoice tab
    // and the Money list both read these CRM documents, so the invoice is
    // real the moment this returns. Idempotent: a second tap reuses the
    // existing invoice instead of stacking drafts.
    async startJobInvoice(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id ?? payload.jobId);
      if (!Number.isSafeInteger(jobId) || jobId < 1) fail(400, 'Choose a job for the new invoice.');
      const job = await one('SELECT id, contact_id, job_code, description FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL',
        [jobId, scope.workspaceId, scope.projectId]);
      if (!job) fail(404, 'Job not found');
      const existing = await one("SELECT id FROM crm_documents WHERE workspace_id=? AND project_id=? AND field_job_id=? AND kind='invoice' AND status<>'void' ORDER BY id DESC LIMIT 1",
        [scope.workspaceId, scope.projectId, jobId]);
      if (existing) return { invoice_id: Number(existing.id), existing: true };
      if (!job.contact_id) fail(422, 'Add a customer to this job before starting an invoice.');
      const title = String((job.description || '').split('\n')[0].trim() || (job.job_code ? `Job ${job.job_code}` : `Job #${job.id}`)).slice(0, 160);
      const doc = await crmCreateDocument(scope, { kind: 'invoice', contact_id: job.contact_id, field_job_id: job.id, title });
      return { invoice_id: Number(doc.id), existing: false };
    },

    // F1/B8: ROS-native draft invoice editing — add a line to the job's draft invoice.
    async addJobInvoiceLine(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id ?? payload.jobId);
      const draft = await one("SELECT id FROM crm_documents WHERE workspace_id=? AND project_id=? AND field_job_id=? AND kind='invoice' AND status='draft' ORDER BY id DESC LIMIT 1",
        [scope.workspaceId, scope.projectId, jobId]);
      if (!draft) fail(404, 'This job has no draft invoice yet. Start the invoice first.');
      const out = await crmAddLine(scope, { document_id: Number(draft.id),
        description: String(payload.description || ''), quantity: payload.quantity ?? 1,
        unit_price: payload.unit_price ?? payload.unit_price_dollars ?? 0, unit: payload.unit || 'each' });
      return { invoice_id: Number(draft.id), ...out };
    },

    // F1/B8: ROS-native issue — finalize the job's draft invoice without leaving ROS.
    async issueJobInvoice(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id ?? payload.jobId);
      const draft = await one("SELECT id FROM crm_documents WHERE workspace_id=? AND project_id=? AND field_job_id=? AND kind='invoice' AND status='draft' ORDER BY id DESC LIMIT 1",
        [scope.workspaceId, scope.projectId, jobId]);
      if (!draft) fail(404, 'This job has no draft invoice to issue.');
      const out = await crmFinalize(scope, { document_id: Number(draft.id) });
      return { invoice_id: Number(draft.id), ...out };
    },

    async logManualCall(payload = {}) {
      const scope = scopeFor(payload);
      let contact = null;
      if (payload.phone) {
        contact = await one('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND (phone=? OR phone_mobile=?) AND archived_at IS NULL ORDER BY id LIMIT 1',
          [scope.workspaceId, scope.projectId, payload.phone, payload.phone]);
      }
      if (!contact) {
        contact = await createContactTx(scope, { name: payload.caller_name || 'Unknown Caller', phone: payload.phone || '' });
      }
      let disp = null;
      if (payload.outcome) {
        const label = String(payload.outcome).replace(/_/g, ' ');
        disp = await one('SELECT id FROM crm_call_dispositions WHERE workspace_id=? AND project_id=? AND LOWER(label)=? ORDER BY id LIMIT 1',
          [scope.workspaceId, scope.projectId, label]);
        if (!disp) {
          const ins = await q('INSERT INTO crm_call_dispositions (workspace_id, project_id, label) VALUES (?,?,?)',
            [scope.workspaceId, scope.projectId, label]);
          disp = { id: ins.insertId };
        }
      }
      // F1/B18: link the call to a job when one was picked — it must be one of this
      // contact's jobs in this project.
      let jobId = null;
      if (payload.job_id) {
        const j = await one('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND contact_id=? AND deleted_at IS NULL',
          [Number(payload.job_id), scope.workspaceId, scope.projectId, contact.id]);
        if (!j) fail(404, 'That job does not belong to this caller.');
        jobId = Number(j.id);
      }
      const r = await q(
        `INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, opportunity_id, disposition_id, direction, duration_sec, note, called_at, logged_by, job_id)
         VALUES (?,?,?,?,?,?,?,?,NOW(3),?,?)`,
        [scope.workspaceId, scope.projectId, contact.id, null, disp?.id ?? null,
         payload.direction || 'outbound', 0, payload.notes || '', scope.userId ?? null, jobId]);
      return { id: Number(r.insertId), project: scope.projectId, contact_id: Number(contact.id), job_id: jobId, ...payload };
    },

    async seedDefaultBooks(args = {}) {
      const scope = scopeFor(args);
      const existing = await settingsRow(scope).catch(() => null);
      if (existing?.chart) return { created: 0, chart: existing.chart };
      const out = await setupBook(scope, { chart: 'contractor' });
      return { created: out.accounts ?? 0, chart: out.chart };
    },

    async renameBusiness(payload = {}) {
      const scope = scopeFor(payload);
      await q('UPDATE projects SET name=? WHERE id=? AND workspace_id=?',
        [String(payload.name || '').slice(0, 120), scope.projectId, scope.workspaceId]);
      return { project: scope.projectId, name: payload.name };
    },

    async saveCompanyProfile(payload = {}) {
      const scope = scopeFor(payload);
      if (!scope.projectId) throw new Error('Valid project is required to save company profile');
      const companyName = String(payload.company_name || payload.name || '').trim().slice(0, 120);
      const rawBrand = String(payload.brand_key || 'default').trim().toLowerCase();
      const brandKey = APPROVED_BRAND_KEYS.has(rawBrand) ? rawBrand : 'default';
      const paletteKey = Object.prototype.hasOwnProperty.call(BRAND_PALETTES, brandKey) ? brandKey : 'default';
      const primaryColor = BRAND_PALETTES[paletteKey].primary;

      if (companyName) {
        await q(
          'UPDATE projects SET name=?, brand_key=? WHERE id=? AND workspace_id=?',
          [companyName, brandKey, scope.projectId, scope.workspaceId]
        ).catch(() =>
          q('UPDATE projects SET name=? WHERE id=? AND workspace_id=?', [companyName, scope.projectId, scope.workspaceId])
        );
      } else {
        await q(
          'UPDATE projects SET brand_key=? WHERE id=? AND workspace_id=?',
          [brandKey, scope.projectId, scope.workspaceId]
        ).catch(() => null);
      }

      const profileJson = JSON.stringify({
        phone: String(payload.phone || '').slice(0, 40),
        email: String(payload.email || '').slice(0, 120),
        address: String(payload.address || '').slice(0, 240),
        brand_key: brandKey,
      });

      const profileKey = companyProfileKvKey(scope.projectId);
      const colorKey = projectBrandKey(scope.projectId, 'color');
      await q(
        'INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)',
        [scope.workspaceId, profileKey, profileJson]
      );
      await q(
        'INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)',
        [scope.workspaceId, colorKey, primaryColor]
      );

      if (payload.logo_data_url) {
        const logoKey = projectBrandKey(scope.projectId, 'logo');
        await q(
          'INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)',
          [scope.workspaceId, logoKey, String(payload.logo_data_url)]
        );
      }

      return store.getCompanyProfile({ projectId: scope.projectId });
    },

    async setChecklistItem(payload = {}) {
      const scope = scopeFor(payload);
      const done = payload.done ? 1 : 0;
      const r = await q(
        `UPDATE field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id
            SET i.done=?, i.done_at=${done ? 'NOW(3)' : 'NULL'}
          WHERE i.id=? AND c.job_id=? AND c.workspace_id=? AND c.project_id=?`,
        [done, Number(payload.item_id), Number(payload.job_id), scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) throw new Error('Checklist item not found for this job');
      return { ...payload };
    },

    async createExpense(payload = {}) {
      const scope = scopeFor(payload);
      if (!payload.job_id) throw new Error('ROS quick expense requires a job (field_costs is job-scoped)');
      const bucket = { materials: 'materials', labor: 'employee_labor', subcontractor: 'sub_labor' }[payload.category] || 'materials';
      const out = await fieldStore.addCost(scope, {
        job_id: Number(payload.job_id),
        [bucket]: dollars(payload.amount_cents),
        materials_text: [payload.vendor, payload.note].filter(Boolean).join(' — '),
      });
      return { id: Number(out.id), job_id: Number(payload.job_id), project: scope.projectId, amount_cents: Number(payload.amount_cents), category: payload.category };
    },

    async logMileage(payload = {}) {
      const scope = scopeFor(payload);
      const r = await q(
        `INSERT INTO books_mileage (workspace_id, project_id, trip_on, job_id, from_text, to_text, miles_tenths, purpose, business, created_by)
         VALUES (?,?,CURDATE(),?,?,?,?,?,1,?)`,
        [scope.workspaceId, scope.projectId, payload.job_id ?? null, payload.from_place || '', payload.to_place || '',
         Math.round(Number(payload.miles || 0) * 10), payload.note || '', scope.userId ?? null]);
      return { id: Number(r.insertId), project: scope.projectId, ...payload };
    },

    async applyWeatherDelay(payload = {}) {
      const scope = scopeFor(payload);
      const from = String(payload.from_date || '');
      const to = String(payload.to_date || '');
      const days = Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);
      if (!Number.isFinite(days) || days === 0) return { project: scope.projectId, moved_events: 0 };
      const r = await q(
        `UPDATE field_calendar_events SET start_at=DATE_ADD(start_at, INTERVAL ? DAY),
                end_at=CASE WHEN end_at IS NULL THEN NULL ELSE DATE_ADD(end_at, INTERVAL ? DAY) END
          WHERE workspace_id=? AND project_id=? AND DATE(start_at)=?`,
        [days, days, scope.workspaceId, scope.projectId, from]);
      await q('UPDATE field_jobs SET date_build_start=DATE_ADD(date_build_start, INTERVAL ? DAY) WHERE workspace_id=? AND project_id=? AND date_build_start=? AND deleted_at IS NULL',
        [days, scope.workspaceId, scope.projectId, from]);
      return { project: scope.projectId, from_date: from, to_date: to, reason: payload.reason || 'weather', moved_events: Number(r.affectedRows || 0) };
    },

    async recordSubPayout(payload = {}) {
      const scope = scopeFor(payload);
      const vendor = payload.vendor_id
        ? await one('SELECT * FROM books_vendors WHERE id=? AND workspace_id=? AND project_id=?',
            [Number(payload.vendor_id), scope.workspaceId, scope.projectId])
        : null;
      if (!vendor) throw Object.assign(new Error('Vendor not found'), { statusCode: 404 });
      const method = { bank_transfer: 'ach' }[payload.method] || payload.method || 'check';
      const r = await q(
        `INSERT INTO field_ap (workspace_id, project_id, job_id, invoice_no, supplier, invoice_date, amount_cents, paid_at, paid_cents, paid_method, vendor_id)
         VALUES (?,?,?,?,?,CURDATE(),?,CURDATE(),?,?,?)`,
        [scope.workspaceId, scope.projectId, payload.job_id ?? null, '', vendor?.name || vendor?.company || 'Subcontractor',
         Number(payload.amount_cents), Number(payload.amount_cents), method, vendor ? Number(vendor.id) : null]);
      return { id: Number(r.insertId), project: scope.projectId, ...payload };
    },

    async addMaterialLine(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id);
      let order = await one(
        `SELECT id FROM field_material_orders WHERE workspace_id=? AND project_id=? AND job_id=? AND status NOT IN ('delivered','canceled','cancelled') ORDER BY id LIMIT 1`,
        [scope.workspaceId, scope.projectId, jobId]);
      if (!order) {
        const r = await q('INSERT INTO field_material_orders (workspace_id, project_id, job_id, status, created_by) VALUES (?,?,?,?,?)',
          [scope.workspaceId, scope.projectId, jobId, 'open', scope.userId ?? null]);
        order = { id: r.insertId };
      }
      const pos = await one('SELECT COALESCE(MAX(position),0)+1 AS n FROM field_material_order_lines WHERE workspace_id=? AND order_id=?', [scope.workspaceId, order.id]);
      const r = await q(
        'INSERT INTO field_material_order_lines (workspace_id, order_id, position, supplier, name, qty, unit) VALUES (?,?,?,?,?,?,?)',
        [scope.workspaceId, order.id, Number(pos?.n || 1), payload.supplier || '', payload.item || '', Number(payload.qty || 1), payload.unit || 'each']);
      return { id: Number(r.insertId), order_id: Number(order.id), project: scope.projectId, ...payload };
    },

    async recordClockEvent(payload = {}) {
      const scope = scopeFor(payload);
      const jobId = Number(payload.job_id);
      if (!scope.userId) fail(403, 'Sign in to record time.');
      if (!['clock_in', 'clock_out', 'in', 'out'].includes(payload.action)) fail(400, 'Choose clock in or clock out.');
      // An account and its worker have separate IDs. Only team managers can
      // select another worker, and names must be unique on this project's roster.
      const byName = scope.canManageTeam === true && !!payload.worker_name;
      const workers = await q(
        `SELECT id, name FROM field_workers WHERE workspace_id=? AND project_id=? AND active=1
          AND ${byName ? 'name' : 'user_id'}=? LIMIT 2`,
        [scope.workspaceId, scope.projectId, byName ? payload.worker_name : scope.userId]);
      if (workers.length !== 1) fail(409, byName
        ? 'Choose a unique active worker on this project in Timesheets.'
        : 'Ask the owner to link your login to one active worker on this project in Timesheets.');
      const [worker] = workers;
      // Classic owns the clock, single running shift, approved week and history.
      let result;
      if (payload.action === 'clock_out' || payload.action === 'out') {

        const open = await one(
          `SELECT id FROM field_time_entries WHERE workspace_id=? AND project_id=? AND job_id=?
            AND worker_id=? AND ended_at IS NULL ORDER BY id DESC LIMIT 1`,
          [scope.workspaceId, scope.projectId, jobId, worker.id]);
        if (!open) fail(409, 'There is no running timer for this worker on this job.');
        result = await fieldStore.stopTimer(scope, { entry_id: open.id, note: payload.note || undefined });
      } else {
        result = await fieldStore.startTimer(scope, { job_id: jobId, worker_id: worker.id, note: payload.note || '' });
      }
      return { ...result, project: scope.projectId, action: payload.action, worker_name: worker.name };
    },

    // Never file an image or a client-supplied price as proof of approval.
    // The real proposal preview owns option selection, consent and signing.
    async approvalReview(payload = {}) {
      const scope = scopeFor(payload);
      if (payload.entity_type !== 'proposal') fail(409, 'Open the original document to review and sign it.');
      const row = await one(`SELECT p.id, p.job_id, p.status FROM field_proposals p
        JOIN field_jobs j ON j.workspace_id=p.workspace_id AND j.project_id=p.project_id AND j.id=p.job_id
        JOIN crm_documents d ON d.workspace_id=p.workspace_id AND d.project_id=p.project_id AND d.id=p.document_id
        WHERE p.workspace_id=? AND p.project_id=? AND p.id=? AND j.deleted_at IS NULL AND j.archived_at IS NULL`,
      [scope.workspaceId, scope.projectId, Number(payload.entity_id)]);
      if (!row) fail(404, 'Proposal not found');
      await requireJobAccess(scope, row.job_id, 'Proposal not found');
      if (!['draft', 'sent', 'viewed', 'partially_signed'].includes(row.status)) fail(409, 'This proposal is no longer open for signing.');
      return '/field/proposal/' + row.id + '/preview?project=' + scope.projectId;
    },

    async createEquipment(payload = {}) {
      const scope = scopeFor(payload);
      const r = await q(
        'INSERT INTO field_facility_assets (workspace_id, project_id, name, category, location, notes, active) VALUES (?,?,?,?,?,?,1)',
        [scope.workspaceId, scope.projectId, String(payload.name || '').slice(0, 160), String(payload.kind || '').slice(0, 60),
         String(payload.assigned_to || '').slice(0, 120), String(payload.note || '').slice(0, 500)]);
      return { id: Number(r.insertId), project: scope.projectId, ...payload };
    },

    async listEstimatesData(payload = {}) {
      const scope = scopeFor(payload);
      if (scope.canMoney === false) {
        return { estimates: [], proposals: [], fieldProposals: [], fieldEstimates: [] };
      }
      const [estimates, proposals, fieldProposalRows, rawFieldEstimates] = await Promise.all([
        listInvoiceRows(scope, 'estimate'),
        listInvoiceRows(scope, 'proposal'),
        q(
          `SELECT p.id, p.job_id, p.status, p.created_at, j.job_code, COALESCE(c.name, j.company, '') AS customer_name,
                  COALESCE(d.title, 'Field Proposal') AS title, d.total_cents AS amount_cents
             FROM field_proposals p
             JOIN field_jobs j ON j.id=p.job_id AND j.workspace_id=p.workspace_id AND j.project_id=p.project_id
             LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id
             LEFT JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id AND d.project_id=p.project_id
            WHERE p.workspace_id=? AND p.project_id=? AND j.deleted_at IS NULL
            ORDER BY p.id DESC LIMIT 300`,
          [scope.workspaceId, scope.projectId],
        ).catch(() => []),
        listEstimates(scope, {}),
      ]);
      const fieldEstimates = (rawFieldEstimates || []).map((fe) => ({
        id: Number(fe.id),
        job_id: fe.job_id != null ? Number(fe.job_id) : null,
        job_code: fe.job_code || '',
        customer_name: fe.customer_name || '',
        title: fe.name || `Estimate #${fe.id}`,
        estimate_kind: fe.kind || 'structure',
        status: fe.status || 'draft',
        rcv_cents: fe.totals?.rcv_cents != null ? Number(fe.totals.rcv_cents) : null,
        net_claim_cents: fe.totals?.net_claim_cents != null ? Number(fe.totals.net_claim_cents) : null,
        created_at: dtStr(fe.created_at),
        updated_at: dtStr(fe.updated_at),
      }));
      return {
        estimates,
        proposals,
        fieldProposals: fieldProposalRows.map((fp) => ({
          id: Number(fp.id),
          job_id: fp.job_id != null ? Number(fp.job_id) : null,
          job_code: fp.job_code || '',
          title: fp.title || 'Field Proposal',
          customer_name: fp.customer_name || '',
          status: fp.status || 'draft',
          amount_cents: fp.amount_cents != null ? Number(fp.amount_cents) : null,
          created_at: dtStr(fp.created_at),
        })),
        fieldEstimates,
      };
    },
  };

  return store;
}

export default createRosStoreAdapter;
