// Turn selected, unbilled Field labor and job cost rows into an editable draft invoice.
// Worker hourly_rate_cents is a cost/pay rate and is deliberately never used as a customer bill rate.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { txRetry, fail, idOf, str, activity } from '../crm/store.js';
import { requireJobAccess } from './job-access.js';
import { notTrashed } from './boards.js';

const roundDiv = (n, d) => (n * 2n + d) / (2n * d);
const parseIds = (value, label) => {
  const raw = [].concat(value ?? []).filter(v => v !== '' && v != null);
  if (raw.length > 50) fail(400, `Choose up to 50 ${label}`);
  return [...new Set(raw.map(v => idOf(v, label)))];
};
function markupBasisPoints(value) {
  const text = String(value ?? '0').trim();
  if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(text) || Number(text) > 500) fail(400, 'Cost markup must be from 0% to 500%');
  const [whole, decimal = ''] = text.split('.');
  return BigInt(whole) * 100n + BigInt((decimal + '00').slice(0, 2));
}
export function customerTimeQuantityMilli(rawMinutes) {
  const minutes = Number(rawMinutes);
  if (!Number.isSafeInteger(minutes) || minutes <= 0) fail(400, 'Billable time must be a positive whole number of minutes');
  return (BigInt(minutes) * 1000n + 30n) / 60n;
}
export function costChargeCents(rawAmount, markup = '0') {
  const amount = BigInt(rawAmount);
  if (amount < 0n) fail(400, 'A billable cost cannot be negative');
  return roundDiv(amount * (10000n + markupBasisPoints(markup)), 10000n);
}
const activeJob = async (scope, jobId, db = { get: one }, { requireCustomer = false, lock = false } = {}) => {
  const job = await db.get(`SELECT j.id, j.job_code, j.contact_id FROM field_jobs j WHERE j.id=? AND j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL${await notTrashed('j')}${lock ? ' FOR UPDATE' : ''}`,
    [jobId, scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  if (requireCustomer && !job.contact_id) fail(409, 'Add a customer to this job before creating an invoice');
  return job;
}

export async function unbilledForJob(scope, rawJobId) {
  const jobId = idOf(rawJobId, 'Job');
  await activeJob(scope, jobId);
  const [time, rawCosts] = await Promise.all([
    q(`SELECT e.id, e.started_at, e.minutes, e.note, w.name AS worker_name
      FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id
      WHERE e.workspace_id=? AND e.project_id=? AND e.job_id=? AND e.ended_at IS NOT NULL AND e.minutes>0 AND e.billed_document_id IS NULL
      ORDER BY e.started_at, e.id LIMIT 500`, [scope.workspaceId, scope.projectId, jobId]),
    q(`SELECT id, cost_date, materials_cents, sub_labor_cents, employee_labor_cents, materials_text
      FROM field_costs WHERE workspace_id=? AND project_id=? AND job_id=? AND billed_document_id IS NULL
      ORDER BY cost_date, id LIMIT 500`, [scope.workspaceId, scope.projectId, jobId]),
  ]);
  const timeRows = time.map(row => ({ ...row, id: Number(row.id), minutes: Number(row.minutes),
    date: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(row.started_at)) }));
  const costs = rawCosts.map(row => ({ ...row, id: Number(row.id),
    amount_cents: ['materials_cents', 'sub_labor_cents', 'employee_labor_cents'].reduce((sum, key) => sum + Number(row[key] || 0), 0) }))
    .filter(row => row.amount_cents > 0);
  return { time: timeRows, costs };
}

export async function draftInvoiceFromUnbilled(scope, input = {}) {
  const jobId = idOf(input.job_id, 'Job');
  const timeIds = parseIds(input.time_ids, 'time entries');
  const costIds = parseIds(input.cost_ids, 'cost rows');
  if (!timeIds.length && !costIds.length) fail(400, 'Select completed time or job costs to add to the draft invoice');
  const pay = await import('../crm/payments.js');
  const billRate = timeIds.length ? pay.centsOf(input.hourly_bill_rate, 'Customer hourly bill rate') : 0n;
  if (timeIds.length && billRate <= 0n) fail(400, 'Enter a customer hourly bill rate to invoice time; this is separate from worker pay rates');
  const markupBp = markupBasisPoints(input.cost_markup_pct);
  return txRetry(async db => {
    const job = await activeJob(scope, jobId, db, { requireCustomer: true, lock: true });
    const customer = await db.get(`SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL`,
      [job.contact_id, scope.workspaceId, scope.projectId]);
    if (!customer) fail(409, 'Choose an active customer on this job before creating an invoice');
    const times = timeIds.length ? await db.all(`SELECT e.id, e.started_at, e.minutes, e.note, w.name AS worker_name
      FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id
      WHERE e.workspace_id=? AND e.project_id=? AND e.job_id=? AND e.id IN (${timeIds.map(() => '?').join(',')})
        AND e.ended_at IS NOT NULL AND e.minutes>0 AND e.billed_document_id IS NULL FOR UPDATE`,
    [scope.workspaceId, scope.projectId, job.id, ...timeIds]) : [];
    const costs = costIds.length ? await db.all(`SELECT id, cost_date, materials_cents, sub_labor_cents, employee_labor_cents, materials_text
      FROM field_costs WHERE workspace_id=? AND project_id=? AND job_id=? AND id IN (${costIds.map(() => '?').join(',')}) AND billed_document_id IS NULL FOR UPDATE`,
    [scope.workspaceId, scope.projectId, job.id, ...costIds]) : [];
    if (times.length !== timeIds.length || costs.length !== costIds.length) fail(409, 'A selected time or cost row changed or was already billed. Refresh this job and try again.');
    const billableCosts = costs.map(row => ({ ...row, amount: BigInt(row.materials_cents || 0) + BigInt(row.sub_labor_cents || 0) + BigInt(row.employee_labor_cents || 0) }))
      .filter(row => row.amount > 0n);
    if (billableCosts.length !== costs.length) fail(409, 'A selected cost row has no billable amount. Refresh this job and try again.');
    if (times.length + billableCosts.length > 100) fail(400, 'An invoice can contain up to 100 lines');

    const cfg = await db.get('SELECT currency, tax_rate_bp, default_terms FROM crm_payment_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])
      || { currency: 'USD', tax_rate_bp: 0, default_terms: '' };
    const number = await pay.jobNumberFor(db, scope, 'invoice', job.id);
    const title = str(input.title || `Field work — ${job.job_code}`, { max: 160, label: 'Invoice title' });
    const inserted = await db.run(`INSERT INTO crm_documents (workspace_id, project_id, kind, number, contact_id, field_job_id, title, currency, tax_rate_bp, terms, public_token, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, 'invoice', number, customer.id, job.id, title, cfg.currency || 'USD', Number(cfg.tax_rate_bp || 0), cfg.default_terms || '', crypto.randomBytes(16).toString('hex'), scope.userId ?? null]);
    const documentId = Number(inserted.insertId);
    let position = 0;
    const addLine = async ({ sourceType, sourceId, description, quantityMilli, unit, priceCents }) => {
      const line = await db.run(`INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents, field_source_type, field_source_id)
        VALUES (?,?,?,?,?,?,?,?,1,0,?,?)`, [scope.workspaceId, scope.projectId, documentId, position++, description.slice(0, 500), unit,
        quantityMilli.toString(), priceCents.toString(), sourceType, sourceId]);
      return Number(line.insertId);
    };
    for (const row of times) {
      const minutes = BigInt(row.minutes);
      const hoursMilli = customerTimeQuantityMilli(row.minutes);
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(row.started_at));
      const note = String(row.note || '').trim();
      const description = `Labor — ${row.worker_name} · ${minutes} min on ${day}${note ? ` · ${note}` : ''} · customer rate`;
      await addLine({ sourceType: 'time', sourceId: Number(row.id), description, quantityMilli: hoursMilli, unit: 'hour', priceCents: billRate });
      const updated = await db.run('UPDATE field_time_entries SET billed_document_id=? WHERE id=? AND workspace_id=? AND project_id=? AND job_id=? AND billed_document_id IS NULL',
        [documentId, row.id, scope.workspaceId, scope.projectId, job.id]);
      if (updated.affectedRows !== 1) fail(409, 'A selected time entry was billed elsewhere. Refresh this job and try again.');
    }
    for (const row of billableCosts) {
      const charge = costChargeCents(row.amount, input.cost_markup_pct);
      const label = String(row.materials_text || '').trim().slice(0, 420) || `Job cost #${row.id}`;
      const description = `${label}${markupBp ? ` · ${input.cost_markup_pct}% markup` : ''}`;
      await addLine({ sourceType: 'cost', sourceId: Number(row.id), description, quantityMilli: 1000n, unit: 'job', priceCents: charge });
      const updated = await db.run('UPDATE field_costs SET billed_document_id=? WHERE id=? AND workspace_id=? AND project_id=? AND job_id=? AND billed_document_id IS NULL',
        [documentId, row.id, scope.workspaceId, scope.projectId, job.id]);
      if (updated.affectedRows !== 1) fail(409, 'A selected cost row was billed elsewhere. Refresh this job and try again.');
    }
    const doc = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [documentId, scope.workspaceId, scope.projectId]);
    const totals = await pay.recompute(db, doc);
    await activity(db, scope, 'invoice.created', documentId, `Draft invoice from unbilled Field work for ${job.job_code}`);
    return { document_id: documentId, number, line_count: position, total_cents: Number(totals.total), status: 'draft' };
  });
}
