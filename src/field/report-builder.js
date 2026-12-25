// src/field/report-builder.js
// The custom report builder's query layer (migration 108, JobNimbus Classic Reports). A report definition is
// { record_type, columns[], filters[{ field, op, value }], sort { field, dir }, group_by { field, bucket }, aggregates { col: fn } }.
// Every field name, operator, bucket and aggregate is looked up in the tables below; a name that is not there is
// a 400, never an identifier in SQL. Values are always bound parameters. Dates are Eastern (America/New_York):
// a DATE column compares as a calendar day, a DATETIME column (stored UTC) by the Eastern day's boundaries.
import { fail, str } from '../crm/store.js';
import { centsOf, dateOf, fromBusinessTime, BUSINESS_TZ, STATUSES, TYPES, QUOTE_STATUSES, DEAD_STATUSES } from './store.js';
import { redactSql } from './log-privacy.js'; // r12: per-rep commission amounts in Job Log lines

const textLists = ['contains_all', 'contains_any', 'excludes_all'];
export const OPS = ['eq', 'neq', 'contains', ...textLists, 'gt', 'lt', 'between', 'in', 'empty', 'not_empty', 'range'];
export const OP_LABELS = { eq: 'is', neq: 'is not', contains: 'contains', contains_all: 'contains all terms', contains_any: 'contains any term', excludes_all: 'excludes all terms', gt: 'greater than', lt: 'less than', between: 'between', in: 'is one of', empty: 'is empty', not_empty: 'is not empty', range: 'in the period' };
const OPS_BY_TYPE = {
  text: ['eq', 'neq', 'contains', ...textLists, 'in', 'empty', 'not_empty'],
  enum: ['eq', 'neq', 'in', 'empty', 'not_empty'],
  number: ['eq', 'neq', 'gt', 'lt', 'between', 'in', 'empty', 'not_empty'],
  money: ['eq', 'neq', 'gt', 'lt', 'between', 'in', 'empty', 'not_empty'],
  date: ['eq', 'gt', 'lt', 'between', 'range', 'empty', 'not_empty'],
  datetime: ['eq', 'gt', 'lt', 'between', 'range', 'empty', 'not_empty'],
  bool: ['eq'],
};
export const RANGES = ['today', 'yesterday', 'this_week', 'last_week', 'last_7', 'last_30', 'last_90', 'this_month', 'last_month', 'this_quarter', 'ytd', 'last_year', 'last_12_months', 'last_24_months'];
export const RANGE_LABELS = { today: 'Today', yesterday: 'Yesterday', this_week: 'This week', last_week: 'Last week', last_7: 'Last 7 days', last_30: 'Last 30 days', last_90: 'Last 90 days', this_month: 'This month', last_month: 'Last month', this_quarter: 'This quarter', ytd: 'Year to date', last_year: 'Last year', last_12_months: 'Last 12 months', last_24_months: 'Last 24 months' };
export const BUCKETS = ['month', 'week', 'year'];
export const AGGREGATES = ['count', 'sum', 'min', 'max', 'avg'];
export const MAX_FILTERS = 8;
export const MAX_IN = 50;
export const PAGE_SIZES = [25, 50, 100, 250, 500];

// ---- Eastern calendar arithmetic (pure; `now` is injectable for tests) ----
const ET = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function easternDate(at = new Date()) {
  const p = Object.fromEntries(ET.formatToParts(at).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
// Offset of Eastern time from UTC at `at`, as the '+HH:MM' string CONVERT_TZ accepts without timezone tables.
export function easternOffset(at = new Date()) {
  const p = Object.fromEntries(ET.formatToParts(at).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
  const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
  const minutes = Math.round((local - Math.floor(at.getTime() / 60000) * 60000) / 60000);
  const sign = minutes < 0 ? '-' : '+'; const a = Math.abs(minutes);
  return `${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const utc = d => { const [y, m, dd] = d.split('-').map(Number); return Date.UTC(y, m - 1, dd); };
const addDays = (d, n) => iso(utc(d) + n * 86400000);
const monthStart = (d, back = 0) => { const [y, m] = d.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1 - back, 1)); return iso(t.getTime()); };
const monthEnd = (d, back = 0) => { const [y, m] = d.split('-').map(Number); return iso(Date.UTC(y, m - back, 0)); };
// Inclusive calendar range in Eastern time for a named period.
export function relativeRange(name, now = new Date()) {
  if (!RANGES.includes(name)) fail(400, `Period must be one of: ${RANGES.join(', ')}`);
  const today = easternDate(now);
  const dow = (new Date(utc(today)).getUTCDay() + 6) % 7; // Monday = 0
  const monday = addDays(today, -dow);
  const [y, m] = today.split('-').map(Number);
  const qStart = `${y}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0')}-01`;
  switch (name) {
    case 'today': return { from: today, to: today };
    case 'yesterday': return { from: addDays(today, -1), to: addDays(today, -1) };
    case 'this_week': return { from: monday, to: addDays(monday, 6) };
    case 'last_week': return { from: addDays(monday, -7), to: addDays(monday, -1) };
    case 'last_7': return { from: addDays(today, -6), to: today };
    case 'last_30': return { from: addDays(today, -29), to: today };
    case 'last_90': return { from: addDays(today, -89), to: today };
    case 'this_month': return { from: monthStart(today), to: monthEnd(today) };
    case 'last_month': return { from: monthStart(today, 1), to: monthEnd(today, 1) };
    case 'this_quarter': return { from: qStart, to: monthEnd(qStart, -2) };
    case 'ytd': return { from: `${y}-01-01`, to: today };
    case 'last_year': return { from: `${y - 1}-01-01`, to: `${y - 1}-12-31` };
    case 'last_12_months': return { from: addDays(monthStart(today, 11), 0), to: today };
    case 'last_24_months': return { from: addDays(monthStart(today, 23), 0), to: today };
    default: return fail(400, 'Unknown period');
  }
}
// A/R aging bucket for a balance that is `days` past its due date (negative or 0 = current).
export function agingBucket(days) {
  const d = Number(days);
  if (!Number.isFinite(d) || d <= 30) return '0-30';
  if (d <= 60) return '31-60';
  if (d <= 90) return '61-90';
  return '90+';
}
export const AGING_BUCKETS = ['0-30', '31-60', '61-90', '90+'];
const AGING_SQL = days => `CASE WHEN ${days} <= 30 THEN '0-30' WHEN ${days} <= 60 THEN '31-60' WHEN ${days} <= 90 THEN '61-90' ELSE '90+' END`;

// ---- Record types: the whitelist. sql may be a function of caps ({ status_changed_at: bool }). ----
const F = (label, type, sql, extra = {}) => ({ label, type, sql, ...extra });
const money = (label, sql, extra) => F(label, 'money', sql, extra);
const SOLD = `'${STATUSES.filter(s => !QUOTE_STATUSES.includes(s) && !DEAD_STATUSES.includes(s)).join("','")}'`;
const jobMoney = {
  received_cents: money('Received', `((SELECT COALESCE(SUM(r.paid_cents),0) FROM field_ar r WHERE r.job_id=j.id) + (SELECT COALESCE(SUM(d.paid_cents),0) FROM crm_documents d WHERE d.field_job_id=j.id AND d.workspace_id=j.workspace_id AND d.kind='invoice' AND d.status NOT IN ('draft','void')))`),
  billed_cents: money('Billed (A/R)', `((SELECT COALESCE(SUM(r.amount_cents),0) FROM field_ar r WHERE r.job_id=j.id) + (SELECT COALESCE(SUM(d.total_cents),0) FROM crm_documents d WHERE d.field_job_id=j.id AND d.workspace_id=j.workspace_id AND d.kind='invoice' AND d.status NOT IN ('draft','void')))`),
  costs_cents: money('Job Costing', '(SELECT COALESCE(SUM(COALESCE(k.materials_cents,0)+COALESCE(k.sub_labor_cents,0)+COALESCE(k.employee_labor_cents,0)),0) FROM field_costs k WHERE k.job_id=j.id)'),
  ap_cents: money('A/P', '(SELECT COALESCE(SUM(p.amount_cents),0) FROM field_ap p WHERE p.job_id=j.id)'),
};
jobMoney.total_cost_cents = money('Total cost', `(${jobMoney.costs_cents.sql} + ${jobMoney.ap_cents.sql})`);
jobMoney.gross_profit_cents = money('Gross profit', `(j.price_cents - ${jobMoney.total_cost_cents.sql})`);
jobMoney.outstanding_cents = money('Outstanding', `(j.price_cents - ${jobMoney.received_cents.sql})`);
const docBase = {
  id: F('ID', 'number', 'd.id', { hidden: true }), number: F('Number', 'text', 'd.number'), title: F('Title', 'text', 'd.title'), status: F('Status', 'text', 'd.status'),
  customer: F('Customer', 'text', 'c.name'), customer_email: F('Customer email', 'text', 'c.email'), issue_date: F('Issue date', 'date', 'd.issue_date'), due_date: F('Due date', 'date', 'd.due_date'),
  subtotal_cents: money('Subtotal', 'd.subtotal_cents'), tax_cents: money('Tax', 'd.tax_cents'), total_cents: money('Total', 'd.total_cents'), paid_cents: money('Paid', 'd.paid_cents'),
  credited_cents: money('Credited', 'd.credited_cents'), balance_cents: money('Balance', '(d.total_cents - d.paid_cents - d.credited_cents)'), /* 109: credit memos */ created_at: F('Created', 'datetime', 'd.created_at'), updated_at: F('Updated', 'datetime', 'd.updated_at'),
};
export const RECORD_TYPES = {
  contacts: {
    label: 'Contacts', from: 'crm_contacts c', scope: 'c', link: r => `/crm/contacts?contact=${r.id}`,
    fields: {
      id: F('ID', 'number', 'c.id', { hidden: true }), name: F('Name', 'text', 'c.name'), email: F('Email', 'text', 'c.email'), phone: F('Phone', 'text', 'c.phone'),
      company: F('Company', 'text', 'c.company'), source: F('Source', 'text', 'c.source'), lead_source: F('Lead source (external)', 'text', 'c.external_lead_source'),
      jobs: F('Jobs', 'number', caps => `(SELECT COUNT(*) FROM field_jobs j WHERE j.contact_id=c.id AND j.archived_at IS NULL${caps.deleted_at ? ' AND j.deleted_at IS NULL' : ''})`),
      archived: F('Archived', 'bool', '(c.archived_at IS NOT NULL)'), created_at: F('Created', 'datetime', 'c.created_at'),
    },
    defaults: { columns: ['name', 'email', 'phone', 'company', 'source', 'jobs', 'created_at'], sort: { field: 'created_at', dir: 'desc' } },
  },
  jobs: {
    label: 'Jobs', from: 'field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id', scope: 'j', jobs: 'inner', link: r => `/field/job?job=${r.id}`, bulk: true,
    fields: {
      id: F('ID', 'number', 'j.id', { hidden: true }), revision: F('Revision', 'number', 'j.revision', { hidden: true }), job_code: F('Job ID', 'text', 'j.job_code'),
      customer: F('Customer', 'text', 'c.name'), customer_phone: F('Customer phone', 'text', 'c.phone'), contact_source: F('Contact source', 'text', 'c.source'),
      status: F('Status', 'enum', 'j.status', { values: STATUSES }), type: F('Type', 'enum', 'j.type', { values: TYPES }), company: F('Company', 'text', 'j.company'),
      address: F('Address', 'text', 'j.address'), lead_source: F('Lead source', 'text', 'j.lead_source'), sales_rep: F('Sales rep', 'text', 'j.sales_rep'), crew: F('Crew', 'text', 'j.crew'),
      location: F('Company location', 'text', '(SELECT loc.name FROM workspace_locations loc WHERE loc.id=j.location_id AND loc.workspace_id=j.workspace_id)'),
      build_days: F('Build duration (calendar days)', 'number', 'CASE WHEN j.date_build_end >= j.date_build_start THEN DATEDIFF(j.date_build_end, j.date_build_start) + 1 END'),
      squares: F('Squares', 'number', 'j.squares'), price_cents: money('Price', 'j.price_cents'), ...jobMoney,
      sold: F('Sold', 'bool', `(j.status IN (${SOLD}))`),
      date_received: F('Date received', 'date', 'j.date_received'), date_sales: F('Sales date', 'date', 'j.date_sales'), date_contract: F('Contract date', 'date', 'j.date_contract'),
      date_build_start: F('Build start', 'date', 'j.date_build_start'), date_build_end: F('Build end', 'date', 'j.date_build_end'), date_completed: F('Date completed', 'date', 'j.date_completed'),
      // Days the job has sat in its current status: from field_jobs.status_changed_at when a peer batch added it, else from the last update. CURDATE (session zone, like the NOW() that stamps both), not UTC_DATE: after 20:00 EDT those disagree.
      days_in_status: F('Days in status', 'number', caps => `DATEDIFF(CURDATE(), DATE(${caps.status_changed_at ? 'COALESCE(j.status_changed_at, j.updated_at)' : 'j.updated_at'}))`),
      archived: F('Archived', 'bool', '(j.archived_at IS NOT NULL)'), created_at: F('Created', 'datetime', 'j.created_at'), updated_at: F('Updated', 'datetime', 'j.updated_at'),
    },
    defaults: { columns: ['job_code', 'customer', 'status', 'type', 'sales_rep', 'price_cents', 'received_cents', 'date_received'], sort: { field: 'updated_at', dir: 'desc' } },
  },
  tasks: {
    label: 'Tasks', from: 'crm_tasks t JOIN crm_contacts c ON c.id=t.contact_id LEFT JOIN users u ON u.id=t.assignee_id', scope: 't', link: r => `/crm/tasks?task=${r.id}`, bulk: true,
    fields: {
      id: F('ID', 'number', 't.id', { hidden: true }), title: F('Title', 'text', 't.title'), contact: F('Contact', 'text', 'c.name'), assignee: F('Assignee', 'text', 'u.name'),
      assignee_id: F('Assignee ID', 'number', 't.assignee_id', { hidden: true }), done: F('Done', 'bool', '(t.completed_at IS NOT NULL)', { hidden: true }),
      due_at: F('Due', 'datetime', 't.due_at'), completed: F('Completed', 'bool', '(t.completed_at IS NOT NULL)'),
      completed_at: F('Completed at', 'datetime', 't.completed_at'), created_at: F('Created', 'datetime', 't.created_at'),
    },
    defaults: { columns: ['title', 'contact', 'assignee', 'due_at', 'completed'], sort: { field: 'due_at', dir: 'asc' } },
  },
  estimates: { label: 'Estimates', from: 'crm_documents d JOIN crm_contacts c ON c.id=d.contact_id', scope: 'd', where: "d.kind='estimate'", link: r => `/field/payments?tab=estimates&doc=${r.id}`, fields: docBase, defaults: { columns: ['number', 'customer', 'status', 'issue_date', 'total_cents'], sort: { field: 'created_at', dir: 'desc' } } },
  invoices: {
    label: 'Invoices', from: 'crm_documents d JOIN crm_contacts c ON c.id=d.contact_id', scope: 'd', where: "d.kind='invoice'", link: r => `/field/payments?tab=invoices&doc=${r.id}`,
    fields: { ...docBase, days_overdue: F('Days past due', 'number', 'DATEDIFF(UTC_DATE(), d.due_date)'), aging: F('Aging', 'enum', AGING_SQL('DATEDIFF(UTC_DATE(), COALESCE(d.due_date, d.issue_date))'), { values: AGING_BUCKETS }) },
    defaults: { columns: ['number', 'customer', 'status', 'issue_date', 'due_date', 'total_cents', 'paid_cents', 'balance_cents'], sort: { field: 'due_date', dir: 'asc' } },
  },
  payments: {
    label: 'Payments', from: 'crm_manual_payments p JOIN crm_documents d ON d.id=p.document_id JOIN crm_contacts c ON c.id=d.contact_id', scope: 'p', link: r => `/field/payments?tab=invoices&doc=${r.document_id}`,
    fields: {
      id: F('ID', 'number', 'p.id', { hidden: true }), document_id: F('Invoice ID', 'number', 'p.document_id', { hidden: true }), invoice: F('Invoice', 'text', 'd.number'), customer: F('Customer', 'text', 'c.name'),
      amount_cents: money('Amount', 'p.amount_cents'), method: F('Method', 'text', 'p.method'), reference: F('Reference', 'text', 'p.reference'), received_on: F('Received on', 'date', 'p.received_on'), created_at: F('Recorded', 'datetime', 'p.created_at'),
    },
    defaults: { columns: ['received_on', 'invoice', 'customer', 'amount_cents', 'method', 'reference'], sort: { field: 'received_on', dir: 'desc' } },
  },
  ar: {
    label: 'Receivables (A/R)', from: 'field_ar r JOIN field_jobs j ON j.id=r.job_id LEFT JOIN crm_contacts c ON c.id=j.contact_id', scope: 'r', jobs: 'inner', link: r => `/field/job?job=${r.job_id}&tab=ar`,
    fields: {
      id: F('ID', 'number', 'r.id', { hidden: true }), job_id: F('Job ID', 'number', 'r.job_id', { hidden: true }), job_code: F('Job ID', 'text', 'j.job_code'), customer: F('Customer', 'text', 'c.name'),
      invoice_no: F('Invoice no', 'text', 'r.invoice_no'), invoice_date: F('Invoice date', 'date', 'r.invoice_date'), due_date: F('Due date', 'date', 'r.due_date'),
      amount_cents: money('Amount', 'r.amount_cents'), paid_cents: money('Paid', 'r.paid_cents'), balance_cents: money('Balance', '(r.amount_cents - r.paid_cents)'),
      days_past_due: F('Days past due', 'number', 'DATEDIFF(UTC_DATE(), COALESCE(r.due_date, r.invoice_date))'),
      aging: F('Aging', 'enum', AGING_SQL('DATEDIFF(UTC_DATE(), COALESCE(r.due_date, r.invoice_date))'), { values: AGING_BUCKETS }), created_at: F('Created', 'datetime', 'r.created_at'),
    },
    defaults: { columns: ['job_code', 'customer', 'invoice_no', 'invoice_date', 'due_date', 'amount_cents', 'paid_cents', 'balance_cents', 'aging'], sort: { field: 'due_date', dir: 'asc' } },
  },
  costs: {
    label: 'Costs (Job Costing + A/P)', scope: 'x', jobs: 'inner', link: r => `/field/job?job=${r.job_id}&tab=${r.kind === 'ap' ? 'ap' : 'costing'}`,
    from: `(SELECT 'costing' AS kind, id, workspace_id, project_id, job_id, cost_date AS on_date, materials_cents, sub_labor_cents, employee_labor_cents,
        (COALESCE(materials_cents,0)+COALESCE(sub_labor_cents,0)+COALESCE(employee_labor_cents,0)) AS amount_cents, '' AS supplier, '' AS invoice_no, created_at FROM field_costs
      UNION ALL SELECT 'ap', id, workspace_id, project_id, job_id, invoice_date, NULL, NULL, NULL, amount_cents, supplier, invoice_no, created_at FROM field_ap) x
      JOIN field_jobs j ON j.id=x.job_id`,
    fields: {
      id: F('ID', 'number', 'x.id', { hidden: true }), job_id: F('Job ID', 'number', 'x.job_id', { hidden: true }), kind: F('Kind', 'enum', 'x.kind', { values: ['costing', 'ap'] }), job_code: F('Job ID', 'text', 'j.job_code'),
      on_date: F('Date', 'date', 'x.on_date'), amount_cents: money('Amount', 'x.amount_cents'), materials_cents: money('Materials', 'x.materials_cents'), sub_labor_cents: money('Sub labor', 'x.sub_labor_cents'),
      employee_labor_cents: money('Employee labor', 'x.employee_labor_cents'), supplier: F('Supplier', 'text', 'x.supplier'), invoice_no: F('Invoice no', 'text', 'x.invoice_no'), created_at: F('Created', 'datetime', 'x.created_at'),
    },
    defaults: { columns: ['job_code', 'kind', 'on_date', 'supplier', 'amount_cents'], sort: { field: 'on_date', dir: 'desc' } },
  },
  budgets: {
    label: 'Job budgets', scope: 'b', jobs: 'inner',
    from: 'field_budgets b JOIN field_jobs j ON j.id=b.job_id AND j.workspace_id=b.workspace_id AND j.project_id=b.project_id',
    link: r => `/field/job?job=${r.job_id}&tab=budget`,
    fields: {
      id: F('ID', 'number', 'b.id', { hidden: true }), job_id: F('Job ID', 'number', 'b.job_id', { hidden: true }),
      job_code: F('Job ID', 'text', 'j.job_code'), cost_type: F('Cost type', 'text', 'b.cost_type'),
      planned_cents: money('Planned', 'b.planned_cents'), note: F('Note', 'text', 'b.note'), updated_at: F('Updated', 'datetime', 'b.updated_at'),
    },
    defaults: { columns: ['job_code', 'cost_type', 'planned_cents', 'note'], sort: { field: 'updated_at', dir: 'desc' } },
  },
  time_entries: {
    label: 'Time entries', from: 'field_time_entries e JOIN field_workers w ON w.id=e.worker_id JOIN field_jobs j ON j.id=e.job_id', scope: 'e', jobs: 'inner', link: r => `/field/job?job=${r.job_id}&tab=time`,
    fields: {
      id: F('ID', 'number', 'e.id', { hidden: true }), job_id: F('Job ID', 'number', 'e.job_id', { hidden: true }), worker: F('Worker', 'text', 'w.name'), job_code: F('Job ID', 'text', 'j.job_code'),
      started_at: F('Started', 'datetime', 'e.started_at'), ended_at: F('Ended', 'datetime', 'e.ended_at'), minutes: F('Minutes', 'number', 'e.minutes'), break_minutes: F('Break (min)', 'number', 'e.break_minutes'),
      cost_cents: money('Labor cost', 'ROUND(e.minutes * w.hourly_rate_cents / 60)'), running: F('Running', 'bool', '(e.ended_at IS NULL)'), note: F('Note', 'text', 'e.note'), created_at: F('Created', 'datetime', 'e.created_at'),
    },
    defaults: { columns: ['worker', 'job_code', 'started_at', 'minutes', 'cost_cents', 'note'], sort: { field: 'started_at', dir: 'desc' } },
  },
  expenses: {
    label: 'Company expenses', from: 'field_company_expenses x', scope: 'x', link: () => '/field/expenses',
    fields: {
      id: F('ID', 'number', 'x.id', { hidden: true }), supplier: F('Supplier', 'text', 'x.supplier'), payee: F('Payee', 'text', 'x.payee'), invoice_no: F('Invoice no', 'text', 'x.invoice_no'),
      invoice_date: F('Invoice date', 'date', 'x.invoice_date'), amount_cents: money('Amount', 'x.amount_cents'), source: F('Source', 'text', 'x.source'), created_at: F('Created', 'datetime', 'x.created_at'),
    },
    defaults: { columns: ['invoice_date', 'supplier', 'payee', 'invoice_no', 'amount_cents'], sort: { field: 'invoice_date', dir: 'desc' } },
  },
  activity: {
    label: 'User activity', from: 'crm_activity a LEFT JOIN users u ON u.id=a.actor_id', scope: 'a', link: () => '',
    fields: {
      id: F('ID', 'number', 'a.id', { hidden: true }), user: F('User', 'text', 'u.name'), user_email: F('User email', 'text', 'u.email'), action: F('Action', 'text', 'a.action'),
      detail: F('Detail', 'text', 'a.detail'), entity_id: F('Record ID', 'number', 'a.entity_id'), created_at: F('When', 'datetime', 'a.created_at'),
      inbound_email: F('Received email', 'bool', `(a.action='message.received' AND EXISTS (
        SELECT 1 FROM crm_messages m WHERE m.id=a.entity_id AND m.workspace_id=a.workspace_id
        AND m.project_id=a.project_id AND m.direction='inbound' AND m.channel='email'))`),
    },
    defaults: { columns: ['created_at', 'user', 'action', 'detail'], sort: { field: 'created_at', dir: 'desc' } },
  },
  log: {
    // r12 log privacy (migration 128): logPrivacy marks the type whose `said` hides other reps' commission amounts from
    // a limited login (rowLimits ownerUserId); the column is a SQL CASE, so filters, sort, group and every export agree.
    label: 'Job Log', from: 'field_log l LEFT JOIN field_jobs j ON j.id=l.job_id', scope: 'l', jobs: 'left', logPrivacy: true, link: r => (r.job_id ? `/field/job?job=${r.job_id}&tab=log` : ''),
    fields: {
      id: F('ID', 'number', 'l.id', { hidden: true }), job_id: F('Job ID', 'number', 'l.job_id', { hidden: true }), job_code: F('Job ID', 'text', 'j.job_code'), kind: F('Kind', 'text', 'l.kind'),
      said: F('Entry', 'text', caps => (caps?.logViewerUserId != null ? redactSql('l', caps.logViewerUserId) : 'l.said')), next_action: F('Next action', 'text', 'l.next_action'), source: F('Source', 'text', 'l.source'), created_at: F('When', 'datetime', 'l.created_at'),
    },
    defaults: { columns: ['created_at', 'job_code', 'kind', 'said', 'source'], sort: { field: 'created_at', dir: 'desc' } },
  },
  commissions: {
    label: 'Commissions', from: 'field_commissions m JOIN field_jobs j ON j.id=m.job_id JOIN field_commission_plans pl ON pl.id=m.plan_id LEFT JOIN field_workers w ON w.id=m.worker_id', scope: 'm', jobs: 'inner', owner: 'w.user_id', link: r => `/field/job?job=${r.job_id}&tab=budget`,
    fields: {
      id: F('ID', 'number', 'm.id', { hidden: true }), job_id: F('Job ID', 'number', 'm.job_id', { hidden: true }), job_code: F('Job ID', 'text', 'j.job_code'), rep: F('Rep', 'text', 'COALESCE(w.name, m.sales_rep)'),
      plan: F('Plan', 'text', 'pl.name'), basis: F('Basis', 'text', 'pl.basis'), basis_cents: money('Basis amount', 'm.basis_cents'), computed_cents: money('Commission', 'm.computed_cents'),
      status: F('Status', 'enum', 'm.status', { values: ['pending', 'approved', 'paid'] }), paid_at: F('Paid at', 'datetime', 'm.paid_at'), note: F('Note', 'text', 'm.note'), created_at: F('Computed', 'datetime', 'm.created_at'),
    },
    defaults: { columns: ['job_code', 'rep', 'plan', 'basis_cents', 'computed_cents', 'status', 'paid_at'], sort: { field: 'created_at', dir: 'desc' } },
  },
  // Books PR 5 (spec "RECORD_TYPES gains ... bills ... vendors"): job bills with vendor, due date, approval and aging. Job
  // bills only (jobs: 'inner'), so an assigned-only report lists its jobs' bills; company expenses stay the expenses type.
  bills: {
    label: 'Bills (job A/P)', from: 'field_ap b JOIN field_jobs j ON j.id=b.job_id LEFT JOIN books_vendors v ON v.id=b.vendor_id AND v.project_id=b.project_id', scope: 'b', jobs: 'inner', link: r => `/books/bill?kind=ap&id=${r.id}`,
    fields: {
      id: F('ID', 'number', 'b.id', { hidden: true }), job_id: F('Job ID', 'number', 'b.job_id', { hidden: true }), job_code: F('Job ID', 'text', 'j.job_code'),
      vendor: F('Vendor', 'text', 'COALESCE(v.name, b.supplier)'), supplier: F('Supplier (as typed)', 'text', 'b.supplier'), invoice_no: F('Invoice no', 'text', 'b.invoice_no'),
      invoice_date: F('Invoice date', 'date', 'b.invoice_date'), due_date: F('Due date', 'date', 'b.due_date'), paid_at: F('Paid date', 'date', 'b.paid_at'),
      amount_cents: money('Amount', 'b.amount_cents'), paid_cents: money('Paid', 'COALESCE(b.paid_cents,0)'), balance_cents: money('Balance', '(b.amount_cents - COALESCE(b.paid_cents,0))'),
      approval: F('Approval', 'enum', 'b.approval', { values: ['none', 'pending', 'approved', 'rejected'] }),
      days_past_due: F('Days past due', 'number', 'DATEDIFF(UTC_DATE(), COALESCE(b.due_date, b.invoice_date))'),
      aging: F('Aging', 'enum', AGING_SQL('DATEDIFF(UTC_DATE(), COALESCE(b.due_date, b.invoice_date))'), { values: AGING_BUCKETS }), created_at: F('Created', 'datetime', 'b.created_at'),
    },
    defaults: { columns: ['job_code', 'vendor', 'invoice_no', 'invoice_date', 'due_date', 'amount_cents', 'paid_cents', 'balance_cents', 'approval', 'aging'], sort: { field: 'due_date', dir: 'asc' } },
  },
  vendors: {
    label: 'Vendors', from: 'books_vendors v', scope: 'v', link: r => `/books/vendor?id=${r.id}`,
    fields: {
      id: F('ID', 'number', 'v.id', { hidden: true }), name: F('Vendor', 'text', 'v.name'), company: F('Company', 'text', 'v.company'), email: F('Email', 'text', 'v.email'), phone: F('Phone', 'text', 'v.phone'),
      terms_days: F('Terms (days)', 'number', 'v.terms_days'), coi_expires_on: F('Insurance certificate expires', 'date', 'v.coi_expires_on'), license_no: F('License #', 'text', 'v.license_no'),
      license_expires_on: F('License expires', 'date', 'v.license_expires_on'), archived: F('Archived', 'bool', '(v.archived_at IS NOT NULL)'), created_at: F('Created', 'datetime', 'v.created_at'),
      track_1099: F('1099', 'bool', '(v.track_1099 = 1)'), w9_on_file: F('W-9 on file', 'bool', '(v.w9_document_id <> 0 AND EXISTS (SELECT 1 FROM field_documents wd WHERE wd.id=v.w9_document_id AND wd.project_id=v.project_id AND wd.archived_at IS NULL))'), // Books PR 6a (never the tax ID)
    },
    defaults: { columns: ['name', 'company', 'email', 'phone', 'terms_days', 'coi_expires_on', 'license_expires_on'], sort: { field: 'name', dir: 'asc' } },
  },
  // Books PR 6a (spec "RECORD_TYPES gains ... mileage"): trips with miles, the IRS rate used and the deduction. driver: an
  // assigned-only login (rowLimits driverUserId) reports only the trips it drove, as src/books/mileage.js shows it.
  // perm: like /books/mileage, the type needs books.view (rowLimits booksView). keepTrashedJobs: a trip on a trashed job
  // stays posted in the ledger and on the mileage page, so it stays in the report too (its Deduction matches both).
  mileage: {
    label: 'Mileage trips', from: 'books_mileage m LEFT JOIN field_jobs j ON j.id=m.job_id LEFT JOIN users u ON u.id=m.driver_user_id', scope: 'm', jobs: 'left', driver: 'm.driver_user_id', perm: 'books.view', keepTrashedJobs: true, link: (r) => `/books/mileage-new?id=${r.id}`,
    fields: {
      id: F('ID', 'number', 'm.id', { hidden: true }), job_id: F('Job ID', 'number', 'm.job_id', { hidden: true }), job_code: F('Job ID', 'text', 'j.job_code'),
      trip_on: F('Date', 'date', 'm.trip_on'), from_text: F('From', 'text', 'm.from_text'), to_text: F('To', 'text', 'm.to_text'), miles: F('Miles', 'number', '(m.miles_tenths / 10)'),
      purpose: F('Purpose', 'text', 'm.purpose'), business: F('Business', 'bool', '(m.business = 1)'),
      rate: F('Rate (cents per mile)', 'number', '(SELECT mr.rate_hundredths / 100 FROM books_mileage_rates mr WHERE mr.id=m.rate_id)'),
      deduction_cents: money('Deduction', 'm.deduction_cents'), vehicle: F('Vehicle', 'text', 'm.vehicle'), driver: F('Driver', 'text', "COALESCE(NULLIF(u.name, ''), u.email)"), created_at: F('Created', 'datetime', 'm.created_at'),
    },
    defaults: { columns: ['trip_on', 'job_code', 'from_text', 'to_text', 'miles', 'purpose', 'deduction_cents', 'vehicle', 'driver'], sort: { field: 'trip_on', dir: 'desc' } },
  },
};
// ---- r13-field (migration 137): work type (Roofr #7) and subcontractor (JN #15) on the Jobs record type ----
RECORD_TYPES.jobs.fields.work_type = F('Work type', 'text', 'j.work_type');
RECORD_TYPES.jobs.fields.subcontractor = F('Subcontractor', 'text', "(SELECT CONCAT(sm.name, IF(sm.company<>'', CONCAT(' (', sm.company, ')'), '')) FROM field_crew_members sm WHERE sm.id=j.subcontractor_member_id AND sm.workspace_id=j.workspace_id)");
// ---- end r13-field ----
export const RECORD_TYPE_KEYS = Object.keys(RECORD_TYPES);

// caps.extra[key] (built per project by src/field/reports.js from what the schema holds) adds optional fields to a
// type, e.g. job labels and job custom fields when migration 095 is present. Their SQL is built here from integer
// ids only (customFieldsOf), so the whitelist stays the only path from a request to SQL.
export function recordType(key, caps = {}) {
  const t = RECORD_TYPES[key];
  if (!t) fail(400, `Record type must be one of: ${RECORD_TYPE_KEYS.join(', ')}`);
  const extra = caps?.extra?.[key];
  return extra && Object.keys(extra).length ? { ...t, fields: { ...t.fields, ...extra } } : t;
}
// Optional job fields from migration 095 (peer batch). labels: whether field_job_labels/_label_links exist;
// customFields: rows of field_job_custom_fields ({ id, name, kind }) for this project.
export function jobExtras({ labels = false, customFields = [] } = {}) {
  const out = {};
  if (labels) out.labels = F('Labels', 'text', "(SELECT GROUP_CONCAT(lb.name ORDER BY lb.name SEPARATOR ', ') FROM field_job_label_links ll JOIN field_job_labels lb ON lb.id=ll.label_id WHERE ll.job_id=j.id)");
  for (const cf of customFields) {
    const id = Number(cf.id);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    const v = `(SELECT cv.value FROM field_job_custom_values cv WHERE cv.job_id=j.id AND cv.field_id=${id})`;
    const type = cf.kind === 'number' ? 'number' : cf.kind === 'date' ? 'date' : cf.kind === 'checkbox' ? 'bool' : 'text';
    const sql = type === 'number' ? `CAST(${v} AS DECIMAL(18,4))` : type === 'date' ? `CAST(${v} AS DATE)` : type === 'bool' ? `(${v} IN ('1','true','yes','on'))` : v;
    out[`cf_${id}`] = F(`${String(cf.name).slice(0, 80)} (custom)`, type, sql, { custom: true });
  }
  return out;
}
export function fieldOf(type, key, what = 'Field') {
  const f = type.fields[key];
  if (!f || typeof key !== 'string') fail(400, `${what} "${String(key).slice(0, 40)}" is not a field of ${type.label}`);
  return f;
}
const sqlOf = (f, caps) => (typeof f.sql === 'function' ? f.sql(caps) : f.sql);
// Column list for a view or CSV: { key, label, kind } (kind 'money' so the page and the xlsx writer format cents).
export const columnsOf = (type, keys) => keys.map(k => ({ key: k, label: type.fields[k].label, kind: type.fields[k].type }));

// ---- definition normalization: everything a page or the API sends becomes this canonical shape ----
function valueOf(f, op, raw) {
  const one = v => {
    if (f.type === 'money') return typeof v === 'number' ? Math.round(v) : centsOf(v, f.label);
    if (f.type === 'number') { const n = Number(v); if (!Number.isFinite(n)) fail(400, `${f.label} must be a number`); return n; }
    if (f.type === 'date' || f.type === 'datetime') return dateOf(v, f.label);
    if (f.type === 'bool') return v === true || v === 1 || v === '1' || v === 'true' || v === 'yes';
    if (f.type === 'enum') { const s = str(v, { max: 80, label: f.label }); if (!f.values.includes(s)) fail(400, `${f.label} must be one of: ${f.values.join(', ')}`); return s; }
    return str(v, { max: 200, label: f.label });
  };
  if (op === 'empty' || op === 'not_empty') return null;
  if (op === 'range') { const s = String(raw || ''); if (!RANGES.includes(s)) fail(400, `Period must be one of: ${RANGES.join(', ')}`); return s; }
  if (op === 'in' || textLists.includes(op)) {
    const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[,\n]/)).map(v => (typeof v === 'string' ? v.trim() : v)).filter(v => v !== '' && v != null);
    if (!list.length) fail(400, `${f.label}: list at least one value`);
    if (list.length > MAX_IN) fail(400, `${f.label}: at most ${MAX_IN} values`);
    return list.map(one);
  }
  if (op === 'between') {
    const pair = Array.isArray(raw) ? raw : String(raw ?? '').split(/\s*(?:,|\.\.|to)\s*/);
    if (pair.length !== 2) fail(400, `${f.label}: between needs two values, like 100,500`);
    const [a, b] = pair.map(one);
    if (a == null || b == null) fail(400, `${f.label}: between needs two values`);
    return [a, b];
  }
  const v = one(raw);
  if (v == null) fail(400, `${f.label}: a value is required`);
  return v;
}
export function normalizeDefinition(input = {}, caps = {}) {
  const def = typeof input === 'string' ? (() => { try { return JSON.parse(input); } catch { return fail(400, 'Definition must be JSON'); } })() : input;
  const type = recordType(def.record_type, caps);
  const columns = [...new Set((Array.isArray(def.columns) ? def.columns : String(def.columns || '').split(',')).map(c => String(c).trim()).filter(Boolean))];
  for (const c of columns) fieldOf(type, c, 'Column');
  if (columns.length > 30) fail(400, 'At most 30 columns');
  const filters = (Array.isArray(def.filters) ? def.filters : []).filter(x => x && (x.field || x.op)).map(x => {
    const f = fieldOf(type, x.field, 'Filter');
    const op = String(x.op || '');
    if (!OPS.includes(op)) fail(400, `Operator must be one of: ${OPS.join(', ')}`);
    if (!OPS_BY_TYPE[f.type].includes(op)) fail(400, `${f.label} cannot use "${OP_LABELS[op]}" (${f.type})`);
    return { field: x.field, op, value: valueOf(f, op, x.value) };
  });
  if (filters.length > MAX_FILTERS) fail(400, `At most ${MAX_FILTERS} filters`);
  let sort = null;
  if (def.sort && def.sort.field) { fieldOf(type, def.sort.field, 'Sort'); sort = { field: def.sort.field, dir: String(def.sort.dir).toLowerCase() === 'desc' ? 'desc' : 'asc' }; }
  let group_by = null;
  if (def.group_by && def.group_by.field) {
    const f = fieldOf(type, def.group_by.field, 'Group by');
    const bucket = def.group_by.bucket ? String(def.group_by.bucket) : null;
    if (bucket && !BUCKETS.includes(bucket)) fail(400, `Group bucket must be one of: ${BUCKETS.join(', ')}`);
    if (bucket && f.type !== 'date' && f.type !== 'datetime') fail(400, `${f.label} is not a date; group by month, week or year needs one`);
    group_by = { field: def.group_by.field, bucket: bucket || null };
  }
  const aggregates = {};
  for (const [k, fn] of Object.entries(def.aggregates && typeof def.aggregates === 'object' ? def.aggregates : {})) {
    if (!fn) continue;
    const f = fieldOf(type, k, 'Aggregate');
    if (!AGGREGATES.includes(fn)) fail(400, `Aggregate must be one of: ${AGGREGATES.join(', ')}`);
    if (fn !== 'count' && f.type !== 'money' && f.type !== 'number') fail(400, `${f.label}: only count works on a ${f.type} column`);
    aggregates[k] = fn;
  }
  return { record_type: def.record_type, columns: columns.length ? columns : [...type.defaults.columns], filters, sort: sort || { ...type.defaults.sort }, group_by, aggregates };
}

// ---- SQL ----
function dayBounds(f, from, to) {
  // [from, to] inclusive Eastern days. DATE columns compare as days; DATETIME (UTC) by the day's instants.
  if (f.type === 'date') return { lo: from, hi: to, hiOp: '<=' };
  return { lo: fromBusinessTime(from, '00:00'), hi: fromBusinessTime(addDays(to, 1), '00:00'), hiOp: '<' };
}
const containsPattern = value => '%' + String(value).replace(/[%_\\]/g, char => '\\' + char) + '%';
function clause(f, col, op, value, now) {
  const a = [];
  const dateish = f.type === 'date' || f.type === 'datetime';
  switch (op) {
    case 'empty': return { sql: f.type === 'text' ? `(${col} IS NULL OR ${col} = '')` : `${col} IS NULL`, args: a };
    case 'not_empty': return { sql: f.type === 'text' ? `(${col} IS NOT NULL AND ${col} <> '')` : `${col} IS NOT NULL`, args: a };
    case 'contains': return { sql: `${col} LIKE ?`, args: [containsPattern(value)] };
    case 'contains_any':
    case 'contains_all':
    case 'excludes_all': {
      const join = op === 'contains_any' ? ' OR ' : ' AND ';
      const match = op === 'excludes_all' ? 'NOT LIKE' : 'LIKE';
      const terms = value.map(() => col + ' ' + match + ' ?').join(join);
      return { sql: '(' + (op === 'excludes_all' ? col + ' IS NULL OR ' : '') + terms + ')', args: value.map(containsPattern) };
    }
    case 'in': return { sql: `${col} IN (${value.map(() => '?').join(',')})`, args: value };
    case 'range': { const r = relativeRange(value, now); const b = dayBounds(f, r.from, r.to); return { sql: `(${col} >= ? AND ${col} ${b.hiOp} ?)`, args: [b.lo, b.hi] }; }
    case 'between': {
      if (dateish) { const b = dayBounds(f, value[0], value[1]); return { sql: `(${col} >= ? AND ${col} ${b.hiOp} ?)`, args: [b.lo, b.hi] }; }
      return { sql: `(${col} BETWEEN ? AND ?)`, args: [value[0], value[1]] };
    }
    case 'eq': {
      if (f.type === 'bool') return { sql: `${col} = ?`, args: [value ? 1 : 0] };
      if (dateish) { const b = dayBounds(f, value, value); return { sql: `(${col} >= ? AND ${col} ${b.hiOp} ?)`, args: [b.lo, b.hi] }; }
      return { sql: `${col} = ?`, args: [value] };
    }
    case 'neq': return { sql: `(${col} IS NULL OR ${col} <> ?)`, args: [value] };
    case 'gt': { if (dateish) { const b = dayBounds(f, value, value); return { sql: `${col} ${b.hiOp === '<' ? '>=' : '>'} ?`, args: [b.hi] }; } return { sql: `${col} > ?`, args: [value] }; }
    case 'lt': { if (dateish) { const b = dayBounds(f, value, value); return { sql: `${col} < ?`, args: [b.lo] }; } return { sql: `${col} < ?`, args: [value] }; }
    default: return fail(400, 'Unknown operator');
  }
}
// Bucket expression for a date or datetime column. DATETIME columns are UTC; the Eastern offset at `now` is applied
// with CONVERT_TZ's numeric form, which needs no timezone tables (MariaDB on Hostinger has none).
function bucketSql(f, col, bucket, now) {
  const d = f.type === 'date' ? col : `DATE(CONVERT_TZ(${col}, '+00:00', '${easternOffset(now)}'))`;
  if (bucket === 'month') return `DATE_FORMAT(${d}, '%Y-%m')`;
  if (bucket === 'year') return `DATE_FORMAT(${d}, '%Y')`;
  return `DATE_FORMAT(DATE_SUB(${d}, INTERVAL WEEKDAY(${d}) DAY), '%Y-%m-%d')`;
}
const aggSql = (fn, expr) => (fn === 'count' ? `COUNT(${expr})` : fn === 'avg' ? `ROUND(AVG(${expr}))` : `${fn.toUpperCase()}(${expr})`);

// Builds every statement one run needs. scope = { workspaceId, projectId }; opts = { offset, limit, caps, now }.
export function buildQuery(scope, def, { offset = 0, limit = 50, caps = {}, now = new Date(), jobIds = null, ownerUserId = null, driverUserId = null, booksView = true } = {}) {
  const type = recordType(def.record_type, caps);
  // Books PR 6a: a type over Books records (mileage) needs the permission its Books page needs.
  if (type.perm === 'books.view' && booksView === false) fail(403, `${type.label} need the "books.view" permission (Books). Ask the workspace owner to change your role on Team.`);
  // r12 log privacy: a limited login (no money.edit/admin) reads other reps' commission lines with the amount hidden.
  if (ownerUserId != null && type.logPrivacy) caps = { ...caps, logViewerUserId: Number(ownerUserId) };
  const col = k => sqlOf(fieldOf(type, k), caps);
  const where = [`${type.scope}.workspace_id=? AND ${type.scope}.project_id=?`];
  const args = [scope.workspaceId, scope.projectId];
  if (type.where) where.push(type.where);
  // Trashed jobs (field_jobs.deleted_at, peer migration 095) are out of every report over jobs or their children.
  if (caps.deleted_at && type.jobs && !type.keepTrashedJobs) where.push(type.jobs === 'left' ? '(j.id IS NULL OR j.deleted_at IS NULL)' : 'j.deleted_at IS NULL');
  // r11: an assigned-only role (src/field/job-access.js) reports only on its jobs. jobIds = null means every job.
  if (jobIds && type.jobs) {
    const inList = jobIds.length ? `j.id IN (${jobIds.map(() => '?').join(',')})` : '1=0';
    where.push(type.jobs === 'left' ? `(j.id IS NULL OR ${inList})` : inList); args.push(...jobIds);
  }
  // r11 BUG-014: a record type with an owner column (commissions: the worker's login) shows a limited login only its own rows.
  if (ownerUserId != null && type.owner) { where.push(`${type.owner}=?`); args.push(Number(ownerUserId)); }
  // Books PR 6a: a record type with a driver column (mileage) shows an assigned-only login only the rows it drove.
  if (driverUserId != null && type.driver) { where.push(`${type.driver}=?`); args.push(Number(driverUserId)); }
  for (const x of def.filters) { const f = fieldOf(type, x.field); const c = clause(f, col(x.field), x.op, x.value, now); where.push(c.sql); args.push(...c.args); }
  const w = where.join(' AND ');
  const hidden = Object.keys(type.fields).filter(k => type.fields[k].hidden);
  const select = [...new Set([...hidden, ...def.columns])].map(k => `${col(k)} AS \`${k}\``).join(', ');
  const sortF = fieldOf(type, def.sort.field);
  const order = `${col(def.sort.field)} ${def.sort.dir === 'desc' ? 'DESC' : 'ASC'}${sortF.hidden ? '' : `, ${col('id')} ASC`}`;
  const lim = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50))); const off = Math.max(0, Math.floor(Number(offset) || 0));
  const aggCols = Object.entries(def.aggregates).map(([k, fn]) => `${aggSql(fn, col(k))} AS \`${fn}__${k}\``);
  const out = {
    rows: { sql: `SELECT ${select} FROM ${type.from} WHERE ${w} ORDER BY ${order} LIMIT ${lim} OFFSET ${off}`, args },
    count: { sql: `SELECT COUNT(*) AS n FROM ${type.from} WHERE ${w}`, args },
    summary: { sql: `SELECT COUNT(*) AS \`count__all\`${aggCols.length ? ', ' + aggCols.join(', ') : ''} FROM ${type.from} WHERE ${w}`, args },
    groups: null, limit: lim, offset: off,
  };
  if (def.group_by) {
    const gf = fieldOf(type, def.group_by.field);
    const g = def.group_by.bucket ? bucketSql(gf, col(def.group_by.field), def.group_by.bucket, now) : col(def.group_by.field);
    out.groups = { sql: `SELECT ${g} AS \`group_key\`, COUNT(*) AS \`count__all\`${aggCols.length ? ', ' + aggCols.join(', ') : ''} FROM ${type.from} WHERE ${w} GROUP BY \`group_key\` ORDER BY \`group_key\` LIMIT 500`, args };
  }
  return out;
}
// The one aggregate an alert or a dashboard tile watches: count of rows, or sum of a money/number column.
export function metricQuery(scope, def, metric, caps = {}, now = new Date(), limits = {}) {
  const type = recordType(def.record_type, caps);
  const d = { ...def, aggregates: metric && metric !== 'count' ? { [metric]: 'sum' } : {} };
  if (metric && metric !== 'count') { const f = fieldOf(type, metric, 'Metric'); if (f.type !== 'money' && f.type !== 'number') fail(400, `${f.label} cannot be summed`); }
  const b = buildQuery(scope, d, { caps, now, jobIds: limits.jobIds ?? null, ownerUserId: limits.ownerUserId ?? null, driverUserId: limits.driverUserId ?? null, booksView: limits.booksView ?? true }); // r11: same limits as the report
  return { sql: b.summary.sql, args: b.summary.args, key: metric && metric !== 'count' ? `sum__${metric}` : 'count__all' };
}
