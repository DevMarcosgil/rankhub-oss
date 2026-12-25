// Job-level change requests never update a proposal, invoice or ledger.
// A request key belongs to one user in one project. Retrying the same save
// reopens its original row, including the original reminder due date.
import { createHash, randomUUID } from 'node:crypto';
import { q, one } from '../db.js';
import { txRetry, fail } from '../crm/store.js';
import { requireJobAccess, contactOwnSql, jobFilterSql, visibleJobIds } from '../field/job-access.js';
import { validateChangeOrderPayload } from './ros-change-order-engine.js';
import { validateRecurringPlanPayload } from './ros-recurring-service-engine.js';
import { validateMaintenanceReminderPayload } from './ros-maintenance-reminder-engine.js';

const validators = { change: validateChangeOrderPayload, plan: validateRecurringPlanPayload, reminder: validateMaintenanceReminderPayload };
const ids = (s) => [s.workspaceId, s.projectId];
const positive = (v) => Number.isSafeInteger(Number(v)) && Number(v) > 0;

async function activeJob(s, jobId, db) {
  if (!positive(jobId)) fail(400, 'Pick a job.');
  const query = 'SELECT id, contact_id, job_code FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL AND deleted_at IS NULL';
  const params = [...ids(s), Number(jobId)];
  const job = db ? await db.get(query + ' FOR UPDATE', params) : await one(query, params);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(s, job.id, 'Job not found', db);
  return job;
}

// Customer-level plans have no job_id. They still belong to the same
// visible set as the customer picker, including when saving by customer ID.
async function serviceContactFilter(s, db = null) {
  const own = await contactOwnSql(s, 'c', db);
  const assigned = await visibleJobIds(s, db);
  if (assigned == null && !s.serviceJobContactsOnly) return own;
  if (assigned?.size === 0) return { sql: ' AND 1=0', args: [] };
  const ids = assigned ? [...assigned] : [];
  const jobLimit = ids.length ? ' AND j.id IN (' + ids.map(() => '?').join(',') + ')' : '';
  return {
    sql: own.sql + ` AND EXISTS (SELECT 1 FROM field_jobs j
      WHERE j.workspace_id=c.workspace_id AND j.project_id=c.project_id
        AND j.contact_id=c.id AND j.deleted_at IS NULL AND j.archived_at IS NULL${jobLimit})`,
    args: [...own.args, ...ids],
  };
}

async function contact(s, id, db) {
  const own = await serviceContactFilter(s, db);
  const sql = `SELECT c.id, c.name FROM crm_contacts c
    WHERE c.workspace_id=? AND c.project_id=? AND c.id=? AND c.deleted_at IS NULL
    AND c.archived_at IS NULL AND c.merged_into_id IS NULL${own.sql}`;
  const params = [...ids(s), id, ...own.args];
  const row = db ? await db.get(sql + ' FOR UPDATE', params) : await one(sql, params);
  if (!row) fail(404, 'Customer not found');
  return row;
}

async function save(s, kind, input) {
  const check = validators[kind](input);
  if (!check.valid) fail(400, check.error);
  const p = check.payload;
  if (p.project !== Number(s.projectId)) fail(404, 'Project not found');
  if ((kind === 'change' || p.price_cents != null) && (s.canMoney === false || s.canEditMoney === false)) fail(403, 'Permission denied');
  if (s.canEditJobs === false) fail(403, 'Permission denied');
  const requestId = input.request_id ?? randomUUID();
  if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestId)) fail(400, 'Invalid request ID');
  const key = [...ids(s), s.userId, requestId];
  const hash = createHash('sha256').update(JSON.stringify([kind, p])).digest('hex');
  return txRetry(async (db) => {
    const job = p.job_id ? await activeJob(s, p.job_id, db) : null;
    if (p.customer_id) {
      await contact(s, p.customer_id, db);
      if (job && Number(job.contact_id) !== p.customer_id) fail(404, 'Job not found');
    }
    // The unique key also covers concurrent retries from a slow connection.
    // A conflicting request never overwrites an earlier record.
    if (kind === 'change') {
      await db.run(`INSERT INTO ros_job_change_requests
        (workspace_id, project_id, created_by, request_id, payload_hash, job_id, description, reason, amount_cents)
        VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id`,
      [...key, hash, p.job_id, p.description, p.reason, p.amount_cents]);
    } else {
      await db.run(`INSERT INTO ros_service_followups
        (workspace_id, project_id, created_by, request_id, payload_hash, customer_id, job_id, kind, title, cadence, interval_months, due_date, price_cents)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,COALESCE(?,DATE_ADD(CURDATE(), INTERVAL ? MONTH)),?)
        ON DUPLICATE KEY UPDATE id=id`,
      [...key, hash, p.customer_id, p.job_id ?? null, kind, p.title ?? p.topic, p.cadence ?? null, p.interval_months ?? null,
        p.next_due_date ?? null, p.interval_months ?? null, p.price_cents ?? null]);
    }
    const row = kind === 'change'
      ? await db.get('SELECT id, payload_hash, status FROM ros_job_change_requests WHERE workspace_id=? AND project_id=? AND created_by=? AND request_id=? FOR UPDATE', key)
      : await db.get("SELECT id, payload_hash, DATE_FORMAT(due_date,'%Y-%m-%d') AS due_date FROM ros_service_followups WHERE workspace_id=? AND project_id=? AND created_by=? AND request_id=? FOR UPDATE", key);
    if (!positive(row?.id)) fail(503, 'Save unavailable');
    if (row.payload_hash !== hash) fail(409, 'A different record already used this request ID.');
    return { ...p, id: Number(row.id), ...(kind === 'reminder' ? { due_date: row.due_date } : {}), ...(kind === 'change' ? { status: row.status } : {}) };
  });
}

async function followups(s, kind) {
  const own = await serviceContactFilter(s);
  const jobs = await jobFilterSql(s, 'f.job_id', { nullable: true });
  const rows = await q(`SELECT f.id, f.project_id, f.customer_id, f.job_id, c.name AS customer_name,
      COALESCE(NULLIF(c.phone, ''), c.phone_mobile, '') AS customer_phone, j.job_code,
      f.title, f.cadence, f.interval_months, DATE_FORMAT(f.due_date,'%Y-%m-%d') AS due_date, f.price_cents
    FROM ros_service_followups f
    JOIN crm_contacts c ON c.workspace_id=f.workspace_id AND c.project_id=f.project_id AND c.id=f.customer_id
    LEFT JOIN field_jobs j ON j.workspace_id=f.workspace_id AND j.project_id=f.project_id AND j.id=f.job_id AND j.deleted_at IS NULL
    WHERE f.workspace_id=? AND f.project_id=? AND f.kind=? AND f.active=1
      AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL${own.sql}${jobs.sql}
    ORDER BY f.due_date, f.id`, [...ids(s), kind, ...own.args, ...jobs.args]);
  return rows.map(({ title, cadence, interval_months, price_cents, due_date, ...r }) => kind === 'plan'
    ? { ...r, title, cadence, active: true, next_due_date: due_date, price_cents: s.canMoney === false || price_cents == null ? null : Number(price_cents) }
    : { ...r, topic: title, interval_months, due_date, remind_on: due_date });
}

export function serviceRecords(scopeFor) {
  const scope = (input) => {
    const s = scopeFor(input);
    if (![s?.workspaceId, s?.projectId, s?.userId].every(positive)) fail(403, 'Sign in and choose a project.');
    return s;
  };
  return {
    createChangeOrder: (p) => save(scope(p), 'change', p),
    createRecurringPlan: (p) => save(scope(p), 'plan', p),
    createMaintenanceReminder: (p) => save(scope(p), 'reminder', p),
    async listRecurringPlans(p) { return followups(scope(p), 'plan'); },
    async listMaintenanceReminders(p) { return followups(scope(p), 'reminder'); },
    async listChangeOrders(p) {
      const s = scope(p);
      if (s.canMoney === false) fail(403, 'Permission denied');
      const job = await activeJob(s, p.job_id ?? p.jobId);
      return q(`SELECT id, job_id, description, reason, amount_cents, status FROM ros_job_change_requests
        WHERE workspace_id=? AND project_id=? AND job_id=? ORDER BY id DESC`, [...ids(s), job.id]);
    },
    // Status flow for the job change-orders page (Gemini Wave 5). The row it
    // moves is the same ros_job_change_requests record createChangeOrder saves;
    // no proposal, invoice or ledger is touched by a status change.
    async updateChangeOrderStatus(p) {
      const s = scope(p);
      if (s.canMoney === false || s.canEditMoney === false) fail(403, 'Permission denied');
      const status = String(p.status || '').toLowerCase();
      if (!['approved', 'declined', 'pending_approval'].includes(status)) fail(400, 'Pick a valid change order status.');
      const job = await activeJob(s, p.job_id ?? p.jobId);
      const id = Number(p.change_order_id ?? p.changeOrderId ?? p.id);
      if (!positive(id)) fail(400, 'Pick a change order.');
      const r = await q('UPDATE ros_job_change_requests SET status=? WHERE workspace_id=? AND project_id=? AND job_id=? AND id=?',
        [status, ...ids(s), job.id, id]);
      if (!r.affectedRows) fail(404, 'Change order not found');
      const [row] = await q('SELECT id, job_id, description, reason, amount_cents, status FROM ros_job_change_requests WHERE workspace_id=? AND project_id=? AND id=?',
        [...ids(s), id]);
      return row;
    },
    async getServiceJob(p) {
      const s = scope(p);
      const job = await activeJob(s, p.jobId);
      const customer = job.contact_id ? await contact(s, job.contact_id) : null;
      return { id: job.id, job_code: job.job_code, customer_id: job.contact_id, customer_name: customer?.name || '' };
    },
    async listServiceCustomers(p) {
      const s = scope(p);
      const own = await serviceContactFilter(s);
      return q(`SELECT c.id, c.name FROM crm_contacts c
        WHERE c.workspace_id=? AND c.project_id=? AND c.deleted_at IS NULL AND c.archived_at IS NULL
          AND c.merged_into_id IS NULL${own.sql} ORDER BY c.name, c.id`, [...ids(s), ...own.args]);
    },
  };
}
