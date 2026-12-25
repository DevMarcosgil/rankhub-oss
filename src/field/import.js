// One-time import of the Roofing Books tabs (pasted CSV: Customers, Master List, Job Costing, Accounts Payable, Accounts Receivable).
// Columns are matched BY HEADER NAME, the same rule Tally uses (projects/tally/schema/sheet-map.json). Unknown columns (the sheet's formula columns such as GP$,
// GM%, Sales Velocity) are listed as ignored, never written. Preview never writes; apply re-checks every row.
import { parseCsv } from '../util/csv.js';
import { fail, createContact, insertNote, emailOf, str } from '../crm/store.js';
import { createJob, insertCost, insertAp, insertAr, insertCompanyExpense, retryTx, centsOf, dateOf, fmtDate, money, squaresOf, writeLog, STATUSES, TYPES, LABELS, DATE_FIELDS, listsCached, typeLabels } from './store.js';
import { addFromImport } from './insurance.js'; // 109: insurance columns of the A/R tab fill the job's claim
import { q, one } from '../db.js'; // r13-field: custom fields and saved mappings

const norm = s => String(s || '').replace(/^﻿/, '').toLowerCase().replace(/[^a-z0-9$#]/g, '');
const TABS = {
  master: {
    required: ['job_code', 'customer_name'],
    cols: {
      company: ['Company'], status: ['Status'], date_received: ['Date Recieved', 'Date Received'], date_completed: ['Date Completed'],
      job_code: ['Job ID'], customer_name: ['Customer Name'], customer_phone: ['Phone a', 'Phone #', 'Phone'], customer_email: ['Email'],
      address: ['Address'], type: ['Type'], lead_source: ['Lead Source'], sales_rep: ['Sales Rep'], squares: ['(Squares)', 'Squares'],
      description: ['Repair Description'], price: ['Repair Price'], date_sales: ['Sales Date'], date_contract: ['Contract Date'],
      date_permit_app: ['Permit App Date'], date_material_del: ['Material Del Date'], crew: ['Crew Assigned'],
      date_build_start: ['Build Start Date'], date_build_end: ['Build End Date'],
    },
  },
  costing: {
    required: ['job_code'],
    cols: { job_code: ['Job ID'], cost_date: ['Date'], revenue: ['Actual Revenue'], materials: ['Actual Materials'], sub_labor: ['Sub Labor'], employee_labor: ['Employee Labor'], materials_text: ['Material List'] },
  },
  ap: {
    required: ['job_code', 'supplier'],
    cols: { invoice_no: ['Invoice or Check #'], job_code: ['Job ID'], supplier: ['Supplier'], invoice_date: ['Invoice Date'], amount: ['Amount Owed'] },
  },
  // The A/R tab's raw sheet headers ("Column 4", "First Payment / ACV Received", ...) are accepted as aliases.
  // Billing Company has no home on field_ar, so it is listed as ignored.
  ar: {
    required: ['job_code'],
    cols: {
      job_code: ['Job ID'], invoice_date: ['Date', 'Column 4'], status: ['Status'], contract: ['Total Contract Price'],
      first: ['First Payment', 'First Payment / ACV Received'], deductible: ['Deductible', 'Deductible Collected'],
      final: ['Final Payment', 'Final Payment / Depreciation'], balance: ['Balance Due'],
      carrier: ['Insurance Company', 'Insurance Carrier', 'Carrier'], claim_number: ['Claim #', 'Claim Number'], // 109
    },
  },
  // Customer ID, Addresses, First Job, Last Job, Jobs and Lifetime $ are derived from jobs, so they are ignored.
  customers: {
    required: ['name'],
    cols: { name: ['Customer Name'], phone: ['Phone'], email: ['Email'], company: ['Billing Company'], notes: ['Notes'] },
  },
};

// Phone compared as digits only; a leading 1 on an 11-digit US number is ignored; under 7 digits is not a match key.
const digitsOf = p => { const d = String(p || '').replace(/\D/g, ''); return d.length === 11 && d[0] === '1' ? d.slice(1) : d; };
const SKIP_CUSTOMER = { disposition: 'skip', note: 'already a customer' };
// Match an existing, non-archived contact (email, then phone digits AND the same name, then exact name when neither is
// usable; BUG-027: a household sharing a phone is two people, so a phone match with another name creates the person). All
// reads are locking reads under the per-project lock taken by the caller, so an overlapping apply cannot slip a
// duplicate between the check and the insert. Throws a CrmError for an email that only an archived contact holds.
async function matchCustomer(db, scope, v, email) {
  const base = [scope.workspaceId, scope.projectId];
  if (email) {
    const hit = await db.get('SELECT id, archived_at FROM crm_contacts WHERE workspace_id=? AND project_id=? AND LOWER(email)=? ORDER BY archived_at IS NULL DESC, id LIMIT 1 FOR UPDATE', [...base, email]);
    if (hit && hit.archived_at) fail(409, 'That email belongs to an archived contact');
    if (hit) return hit;
  }
  const d = digitsOf(v.phone);
  if (d.length >= 7) {
    return db.get(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND archived_at IS NULL
      AND (CASE WHEN LENGTH(REGEXP_REPLACE(phone, '[^0-9]', ''))=11 AND LEFT(REGEXP_REPLACE(phone, '[^0-9]', ''), 1)='1' THEN SUBSTRING(REGEXP_REPLACE(phone, '[^0-9]', ''), 2) ELSE REGEXP_REPLACE(phone, '[^0-9]', '') END)=?
      AND LOWER(TRIM(name))=LOWER(TRIM(?)) ORDER BY id LIMIT 1 FOR UPDATE`, [...base, d, v.name]); // BUG-027: phone + name, never the phone alone
  }
  if (!email) return db.get('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND name=? AND archived_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE', [...base, v.name]);
  return null;
}
// One Customers row. Existing contacts are never modified; a new one gets its Notes cell as a CRM note.
async function customerRow(db, scope, v) {
  if (!v.name) fail(400, 'Customer Name is blank');
  const email = emailOf(v.email);
  const notes = str(v.notes, { max: 4000, label: 'Notes' });
  if (await matchCustomer(db, scope, v, email)) return SKIP_CUSTOMER;
  const ph = v.phone ? phoneOf(v.phone) : { phone: '', note: null };
  const c = await createContact(db, scope, { name: v.name, email, phone: ph.phone, company: v.company, source: 'field' });
  const note = [notes, ph.note].filter(Boolean).join('\n');
  if (note) await insertNote(db, scope, c.id, note);
  return ph.note ? { disposition: 'create', note: 'phone kept as text in the CRM note' } : { disposition: 'create' };
}

// ---- Lenient reads of real historical rows -------------------------------------------------------------------
// A bad OPTIONAL value never rejects a job: the field is left empty and the original text goes into one Job Log note.
const keepText = x => String(x).slice(0, 200);
const noteOf = (label, orig) => `Imported value for ${label}: ${keepText(orig)}`;
function soft(notes, label, orig, parse) {
  if (!orig) return '';
  try { return parse(orig); } catch (e) { if (!e.crm) throw e; notes.push(noteOf(label, orig)); return ''; }
}
// Phone the CRM would refuse (str max 40): keep the digits when they look like a phone (7-15), else nothing.
function phoneOf(phone) {
  try { str(phone, { max: 40, label: 'Phone' }); return { phone, note: null }; } catch (e) { if (!e.crm) throw e; }
  const d = String(phone).replace(/\D/g, '');
  return { phone: d.length >= 7 && d.length <= 15 ? d : '', note: noteOf('Phone', phone) };
}
// The Type labels an imported row may carry: the sheet's Type dropdown (any spelling it lists) plus TYPES (one read
// per transaction, store.listsCached).
async function importTypes(db, scope) {
  const l = (await listsCached(db, scope)).master?.type;
  return l ? typeLabels({ master: { type: { ...l, strict: false } } }) : TYPES;
}
// types: the Type labels in force (sheet-dropdowns: TYPES plus the sheet's own Type dropdown, e.g. "Warranty").
function repairMaster(v, types = TYPES) {
  const notes = [];
  const o = { ...v };
  o.squares = soft(notes, LABELS.squares, v.squares, squaresOf);
  o.price = soft(notes, 'Repair Price', v.price, x => { centsOf(x, 'Price'); return x; });
  for (const d of DATE_FIELDS) if (d in v) { const l = d === 'date_received' ? 'Date Recieved' : LABELS[d]; o[d] = soft(notes, l, v[d], x => dateOf(x, l)); } // BUG-046: import notes quote the sheet's own header
  o.customer_email = soft(notes, 'Email', v.customer_email, x => emailOf(x) || '');
  if (v.customer_phone) { const r = phoneOf(v.customer_phone); o.customer_phone = r.phone; if (r.note) notes.push(r.note); }
  const sv = String(v.status || '').toLowerCase();
  const canon = STATUSES.find(x => x.toLowerCase() === (sv === 'cancelled' ? 'canceled' : sv));
  o.status = canon || (o.date_completed ? 'Completed' : 'Needs Bid');
  if (v.status && !canon) notes.push(noteOf('Status', v.status));
  const ty = types.find(x => x.toLowerCase() === String(v.type || '').toLowerCase());
  o.type = ty || '';
  if (v.type && !ty) notes.push(noteOf('Type', v.type));
  o.customer_name = v.customer_name || v.company || `Unknown customer (Job ${v.job_code})`;
  return { v: o, notes };
}
// Legacy Job IDs differ in spacing and case between tabs: exact (case-insensitive) first, then whitespace-stripped
// when exactly one job in the project matches.
const squash = x => String(x).replace(/\s+/g, '').toLowerCase();
async function findJob(db, scope, code, cache) {
  const lock = 'SELECT * FROM field_jobs WHERE project_id=? AND workspace_id=? AND ';
  const exact = await db.get(`${lock}LOWER(job_code)=LOWER(?) ORDER BY id LIMIT 1 FOR UPDATE`, [scope.projectId, scope.workspaceId, code]);
  if (exact) return exact;
  if (!cache.codes) cache.codes = await db.all('SELECT id, job_code FROM field_jobs WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const hits = cache.codes.filter(r => squash(r.job_code) === squash(code));
  return hits.length === 1 ? db.get(`${lock}id=? FOR UPDATE`, [scope.projectId, scope.workspaceId, hits[0].id]) : null;
}

// r13-field (JN #11, GHL #23): `mapping` ({ header: target }, matched by normalized header) wins over the aliases.
// target = a builtin key of the tab, 'cf:<id>' (a job custom field, Master List only) or '' / 'ignore'.
function mapHeaders(header, spec, mapping = null, customFields = []) {
  const index = {}; const ignored = []; const custom = {};
  const explicit = new Map(Object.entries(mapping || {}).map(([h, t]) => [norm(h), String(t ?? '').trim()]));
  const taken = new Set([...explicit.values()]);
  header.forEach((h, i) => {
    const name = String(h).trim();
    if (explicit.has(norm(h))) {
      const t = explicit.get(norm(h));
      const cf = /^cf:(\d+)$/.exec(t);
      if (cf && customFields.some(f => Number(f.id) === Number(cf[1])) && custom[cf[1]] === undefined) { custom[cf[1]] = i; return; }
      if (spec.cols[t] && index[t] === undefined) { index[t] = i; return; }
      if (name) ignored.push(name);
      return;
    }
    const key = Object.keys(spec.cols).find(k => !taken.has(k) && spec.cols[k].some(alias => norm(alias) === norm(h)));
    if (key && index[key] === undefined) index[key] = i; else if (name) ignored.push(name);
  });
  for (const k of spec.required) if (index[k] === undefined) fail(400, `The CSV is missing the column ${spec.cols[k][0]}`);
  return { index, ignored, custom };
}

// Costing and A/P lines have no natural key, so a re-pasted tab is deduped as a multiset: for each identical
// line (job + every stored field) already imported, that many pasted rows are skipped and the rest inserted.
const t = v => String(v ?? '').trim();
function lineKey(tab, v) {
  if (tab === 'ar') return JSON.stringify([v.invoice_date, v.amount_cents, v.paid_cents]); // v is an arLine()
  return JSON.stringify(tab === 'costing'
    ? [dateOf(v.cost_date, 'Date'), centsOf(v.revenue, 'Actual Revenue'), centsOf(v.materials, 'Actual Materials'), centsOf(v.sub_labor, 'Sub Labor'), centsOf(v.employee_labor, 'Employee Labor'), t(v.materials_text)]
    : [t(v.invoice_no), t(v.supplier), dateOf(v.invoice_date, 'Invoice Date'), centsOf(v.amount, 'Amount Owed')]);
}
const num = x => (x == null ? null : Number(x));
function rowKey(tab, r) {
  if (tab === 'ar') return JSON.stringify([fmtDate(r.invoice_date), num(r.amount_cents), num(r.paid_cents)]);
  return JSON.stringify(tab === 'costing'
    ? [fmtDate(r.cost_date), num(r.revenue_cents), num(r.materials_cents), num(r.sub_labor_cents), num(r.employee_labor_cents), t(r.materials_text)]
    : [t(r.invoice_no), t(r.supplier), fmtDate(r.invoice_date), num(r.amount_cents)]);
}
// field_ar has no source column, so an imported receivable is known by its invoice_no ("Books A/R..."); a receivable
// typed in the app never starts with that, so it never hides a sheet row.
const AR_MARK = 'Books A/R';
const LINE_TABLES = { costing: 'field_costs', ap: 'field_ap', ar: 'field_ar' };
// Locking reads (job row, then its imported lines) serialize two overlapping imports of the same tab and see the
// latest committed lines under REPEATABLE READ, so a double-click Apply cannot insert a line twice.
async function existingCounts(db, tab, job) {
  const imported = tab === 'ar' ? 'invoice_no LIKE ?' : 'source=?';
  const rows = await db.all(`SELECT * FROM ${LINE_TABLES[tab]} WHERE job_id=? AND workspace_id=? AND project_id=? AND ${imported} FOR UPDATE`, [job.id, job.workspace_id, job.project_id, tab === 'ar' ? `${AR_MARK}%` : 'import']);
  const m = new Map();
  for (const r of rows) { const k = rowKey(tab, r); m.set(k, (m.get(k) || 0) + 1); }
  return m;
}

// ---- Accounts Receivable (payments received per job) ----------------------------------------------------------
// One receivable per sheet row: billed = Total Contract Price, paid = First Payment + Deductible + Final Payment.
// Every row needs a job (there is no company-income bucket). A Balance Due that disagrees with price minus payments
// is a note, never a rejection, so Marcos sees it in the preview and on the Job Log.
const AR_MONEY = ['contract', 'first', 'deductible', 'final'];
const AR_LABELS = { contract: 'Total Contract Price', first: 'First Payment', deductible: 'Deductible', final: 'Final Payment', balance: 'Balance Due' };
const hasMoney = v => AR_MONEY.some(k => t(v[k]));
const dollars = c => (c / 100).toFixed(2);
function arLine(v) {
  const c = Object.fromEntries(Object.keys(AR_LABELS).map(k => [k, centsOf(v[k], AR_LABELS[k])]));
  const invoice_date = dateOf(v.invoice_date, 'Date');
  if (AR_MONEY.every(k => c[k] == null)) fail(400, 'No money on row (no contract price or payment)');
  const paid_cents = (c.first || 0) + (c.deductible || 0) + (c.final || 0);
  const notes = [];
  let amount_cents = c.contract;
  if (amount_cents == null) { amount_cents = paid_cents; notes.push('no contract price; billed set to payments'); }
  if (c.balance != null && Math.abs((amount_cents - paid_cents) - c.balance) > 1) notes.push(`balance in sheet ${money(c.balance)} differs`);
  return { invoice_date, amount_cents, paid_cents, notes, invoice_no: cut(v.status ? `${AR_MARK}: ${v.status}` : AR_MARK, 60) };
}

// 109 (JN-290): the raw sheet headers name insurance money. When the A/R tab uses them, each created row also adds
// its ACV, deductible and depreciation to the job's claim (field_job_insurance, src/field/insurance.js). The row's
// paid total is unchanged: those three are still money received on the job, so A/R, Job Profit and balance due stay
// as they were. The plain headers (First Payment, Deductible, Final Payment) are not insurance and fill nothing.
const INSURANCE_HEADERS = { first: 'acv_cents', deductible: 'deductible_cents', final: 'depreciation_received_cents' };
const INSURANCE_ALIAS = { first: 'First Payment / ACV Received', deductible: 'Deductible Collected', final: 'Final Payment / Depreciation' };
function insuranceColumns(header, index) {
  const out = {};
  for (const [k, col] of Object.entries(INSURANCE_HEADERS)) if (index[k] !== undefined && norm(header[index[k]]) === norm(INSURANCE_ALIAS[k])) out[k] = col;
  return out;
}
function insuranceAmounts(v, cols) {
  const out = {};
  for (const [k, col] of Object.entries(cols)) out[col] = centsOf(v[k], AR_LABELS[k]);
  if (v.carrier) out.carrier = cut(v.carrier, 120);
  if (v.claim_number) out.claim_number = cut(v.claim_number, 60);
  return out;
}

// ---- Company expenses (A/P rows tied to no job) ------------------------------------------------------------
// An A/P row whose Job ID is blank or matches no job is a company expense (field_company_expenses), never a job
// cost. The Job ID cell is kept as the payee; it doubles as the supplier when Supplier is blank and the cell is
// a name rather than a job number. Re-pastes dedupe as a multiset over imported company expenses, like job lines.
export const COMPANY_EXPENSE = 'company expense';
const JOB_LIKE = /^\s*\d{2,4}\s*-/;
const cut = (x, n) => String(x || '').slice(0, n).trim();
const expenseKey = e => JSON.stringify([t(e.invoice_no), t(e.supplier), t(e.payee), dateOf(e.invoice_date, 'Invoice Date'), centsOf(e.amount, 'Amount Owed')]);
const expenseRowKey = r => JSON.stringify([t(r.invoice_no), t(r.supplier), t(r.payee), fmtDate(r.invoice_date), num(r.amount_cents)]);
async function companyExpense(db, scope, v, code, st) {
  const e = { ...v, payee: cut(code, 120), supplier: v.supplier || (code && !JOB_LIKE.test(code) ? cut(code, 120) : 'Unknown supplier') };
  const key = expenseKey(e);
  if (!st.left) {
    // Locking read under the project lock taken at the start of an A/P apply, so overlapping applies serialize.
    const rows = await db.all("SELECT * FROM field_company_expenses WHERE workspace_id=? AND project_id=? AND source='import' FOR UPDATE", [scope.workspaceId, scope.projectId]);
    st.left = new Map();
    for (const r of rows) { const k = expenseRowKey(r); st.left.set(k, (st.left.get(k) || 0) + 1); }
  }
  if (st.left.get(key) > 0) { st.left.set(key, st.left.get(key) - 1); return { disposition: 'skip', note: 'already imported (company expense)' }; }
  await insertCompanyExpense(db, scope, { ...e, source: 'import' });
  const why = !code ? 'Job ID is blank' : JOB_LIKE.test(code) ? `No job ${code}; kept as payee` : 'Job ID cell kept as payee';
  const note = v.supplier ? why : `${why}; supplier set to ${e.supplier === 'Unknown supplier' ? 'Unknown supplier' : 'the Job ID cell'}`;
  return { disposition: COMPANY_EXPENSE, note: v.amount ? note : `${note}; no amount in the sheet` }; // live check 10/12: flag it in the report
}

// Undo one failed row. A CrmError (bad cell) only rejects that row. Anything else is rethrown as-is: after a
// deadlock or lock wait timeout InnoDB has already rolled the whole transaction back, so the savepoint is gone
// and ROLLBACK TO fails (1305); the ORIGINAL error must reach retryTx so it sees 1213/1205 and retries.
export async function rejectRow(db, e) {
  try { await db.run('ROLLBACK TO SAVEPOINT r'); } catch (rb) { throw e.crm ? rb : e; }
  if (!e.crm) throw e;
}

async function run(scope, input, write) {
  const spec = TABS[input.tab];
  if (!spec) fail(400, 'tab must be customers, master, costing, ap or ar');
  let rows;
  try { rows = parseCsv(input.csv); } catch (e) { fail(e.statusCode || 400, e.message); }
  if (rows.length < 2 || rows.length > 2001) fail(400, 'Provide a header row and 1-2000 data rows');
  // r13-field: a saved mapping (mapping_id) and/or a typed one (mapping JSON or map_h_N / map_t_N pairs); typed wins.
  const mapping = await mappingOf(scope, input);
  const customFields = input.tab === 'master' ? await jobCustomFields(scope) : [];
  const { index, ignored, custom } = mapHeaders(rows[0], spec, mapping, customFields);
  const insCols = input.tab === 'ar' ? insuranceColumns(rows[0], index) : {}; // 109
  const out = [];
  let customFilled = 0; // r13-field: custom field values written (Master List)
  const body = async (db) => {
    out.length = 0; // retryTx may run this more than once
    // Customers, A/P and A/R: one apply per project at a time, so two overlapping pastes cannot both create the same
    // contact, the same company expense or the same receivable.
    if (['customers', 'ap', 'ar'].includes(input.tab) && !await db.get('SELECT id FROM projects WHERE id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId])) fail(404, 'Project not found');
    const have = new Map(); // job id -> Map(line key -> already-imported count left to match)
    const cache = {};
    const expenses = {}; // company-expense multiset (A/P only)
    customFilled = 0; // r13-field: retryTx may run this more than once
    for (const [n, cells] of rows.slice(1).entries()) {
      const row = n + 2;
      const v = Object.fromEntries(Object.entries(index).map(([k, i]) => [k, (cells[i] ?? '').trim()]));
      const code = v.job_code;
      if (input.tab === 'customers') {
        await db.run('SAVEPOINT r');
        try {
          const res = await customerRow(db, scope, v);
          await db.run('RELEASE SAVEPOINT r');
          out.push({ row, name: v.name || null, ...res });
        } catch (e) {
          await rejectRow(db, e);
          out.push({ row, name: v.name || null, disposition: 'rejected', error: e.message, cells: rows[0].map((_, i) => cells[i] ?? '') }); // r13-field
        }
        continue;
      }
      // Each row runs in a savepoint so one bad row is rejected without undoing the good ones.
      await db.run('SAVEPOINT r');
      try {
        let apJob = null;
        if (input.tab === 'ap') {
          // Live check 10/12: month-label rows ("February" ... "June" in the Supplier cell) became company expenses with
          // no amount and no date, each with its own vendor. A bill carries money or a date; text alone is a label.
          if (!v.amount && !v.invoice_date) fail(400, v.supplier ? 'Blank row (no date or amount; a label such as a month name is not a bill)' : 'Blank row (no supplier, date or amount)');
          apJob = code ? await findJob(db, scope, code, cache) : null;
          if (!apJob) {
            const res = await companyExpense(db, scope, v, code, expenses);
            await db.run('RELEASE SAVEPOINT r');
            out.push({ row, job_code: code || null, ...res });
            continue;
          }
          if (!v.supplier) v.supplier = 'Unknown supplier'; // the Job ID cell held a job, so it is not a supplier name
        }
        if (input.tab === 'ar') {
          if (!code && !hasMoney(v)) fail(400, 'Blank row (no Job ID and no money)');
          if (!code) fail(400, 'Blank Job ID (money with no job)');
          const job = await findJob(db, scope, code, cache);
          if (!job) fail(400, `No job ${code}; every receivable needs a job (import the Master List first)`);
          if (job.archived_at) fail(409, `Job ${code} is archived and read-only`);
          const line = arLine(v);
          const key = lineKey('ar', line);
          if (!have.has(job.id)) have.set(job.id, await existingCounts(db, 'ar', job));
          const left = have.get(job.id);
          if (left.get(key) > 0) {
            left.set(key, left.get(key) - 1);
            out.push({ row, job_code: code, disposition: 'skip', note: 'already imported' });
            await db.run('RELEASE SAVEPOINT r'); continue;
          }
          const note = line.notes.join('; ');
          await insertAr(db, scope, job, {
            invoice_no: line.invoice_no, invoice_date: line.invoice_date, amount: dollars(line.amount_cents), paid: dollars(line.paid_cents),
            source: 'import', said: `Imported from Accounts Receivable row ${row}${note ? ` (${note})` : ''}`,
          });
          await addFromImport(db, scope, job.id, insuranceAmounts(v, insCols)); // 109
          await db.run('RELEASE SAVEPOINT r');
          out.push(note ? { row, job_code: code, disposition: 'create', note } : { row, job_code: code, disposition: 'create' });
          continue;
        }
        if (!code) fail(400, 'Job ID is blank');
        let note;
        if (input.tab === 'master') {
          if (!/^\s*\d{2,4}\s*-/.test(code)) fail(400, 'Not a job row (Job ID must start like 26-…)');
          if (await db.get('SELECT id FROM field_jobs WHERE project_id=? AND job_code=?', [scope.projectId, code])) { out.push({ row, job_code: code, disposition: 'skip', note: 'duplicate Job ID' }); await db.run('RELEASE SAVEPOINT r'); continue; }
          const fixed = repairMaster(v, await importTypes(db, scope)); // sheet-dropdowns: the sheet's Type values are valid here
          const job = await createJob(db, scope, { ...fixed.v, source: 'import', said: `Imported from Master List row ${row}` }, { legacyCode: true });
          customFilled += await fillCustom(db, job.id, cells, custom, customFields, fixed.notes); // r13-field
          if (fixed.notes.length) {
            await writeLog(db, scope, job.id, 'note', fixed.notes.join('; '), { source: 'import' });
            note = `${fixed.notes.length} value${fixed.notes.length > 1 ? 's' : ''} kept as text in the Job Log`;
          }
        } else {
          const job = apJob || await findJob(db, scope, code, cache);
          if (!job) fail(400, `Unknown Job ID ${code}; import the Master List first`);
          if (job.archived_at) fail(409, `Job ${code} is archived and read-only`);
          const key = lineKey(input.tab, v);
          if (!have.has(job.id)) have.set(job.id, await existingCounts(db, input.tab, job));
          const left = have.get(job.id);
          if (left.get(key) > 0) {
            left.set(key, left.get(key) - 1);
            out.push({ row, job_code: code, disposition: 'skip', note: 'already imported' });
            await db.run('RELEASE SAVEPOINT r'); continue;
          }
          const line = { ...v, source: 'import', said: `Imported from ${input.tab === 'ap' ? 'Accounts Payable' : 'Job Costing'} row ${row}` };
          if (input.tab === 'costing') await insertCost(db, scope, job, line); else await insertAp(db, scope, job, line);
        }
        await db.run('RELEASE SAVEPOINT r');
        out.push(note ? { row, job_code: code, disposition: 'create', note } : { row, job_code: code, disposition: 'create' });
      } catch (e) {
        await rejectRow(db, e);
        out.push({ row, job_code: code || null, disposition: 'rejected', error: e.message, cells: rows[0].map((_, i) => cells[i] ?? '') }); // r13-field: cells feed the rejected-rows CSV
      }
    }
    // Preview runs the exact same writes, then throws them away.
    if (!write) throw Object.assign(new Error('preview'), { preview: true });
  };
  try { await retryTx(body); } catch (e) { if (!e.preview) throw e; }
  const counts = Object.fromEntries(['create', 'skip', 'rejected'].map(k => [k, out.filter(r => r.disposition === k).length]));
  if (input.tab === 'ap') counts.company_expense = out.filter(r => r.disposition === COMPANY_EXPENSE).length;
  // r13-field: what each header went to, the custom values written and the header row for the rejected-rows CSV.
  const used = rows[0].map((h, i) => {
    const key = Object.keys(index).find(k => index[k] === i); const cf = Object.keys(custom).find(k => custom[k] === i);
    const cfName = cf ? customFields.find(f => Number(f.id) === Number(cf))?.name : '';
    return { header: String(h).trim(), target: key || (cf ? `cf:${cf}` : ''), label: key ? spec.cols[key][0] : cf ? `${cfName} (custom field)` : 'ignored' };
  });
  return { tab: input.tab, counts, ignored, rows: out, mapping_used: used, custom_values: customFilled, header: rows[0].map(h => String(h).trim()), applied: !!write };
}

// ---- r13-field (round 13, track 4, migration 137): mapping templates, custom fields, the rejected-rows CSV ----
export const MAPPING_TABS = Object.keys(TABS);
// Builtin targets of a tab for the mapping form: [{ key, label }].
export const targetsOf = tab => Object.entries((TABS[tab] || { cols: {} }).cols).map(([key, aliases]) => ({ key, label: aliases[0] }));
export async function jobCustomFields(scope) {
  const rows = await q('SELECT id, name, kind, options FROM field_job_custom_fields WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY position, id LIMIT 100', [scope.workspaceId, scope.projectId]);
  return rows.map(f => { let options = null; try { options = f.options ? (typeof f.options === 'string' ? JSON.parse(f.options) : f.options) : null; } catch { options = null; } return { id: Number(f.id), name: f.name, kind: f.kind, options }; });
}
function mappingFrom(input) {
  let m = input.mapping;
  if (typeof m === 'string' && m.trim()) { try { m = JSON.parse(m); } catch { fail(400, 'Mapping must be a JSON object of header: column'); } }
  const out = m && typeof m === 'object' && !Array.isArray(m) ? { ...m } : {};
  for (let i = 0; i < 200; i++) {
    if (input[`map_h_${i}`] === undefined) continue;
    const h = String(input[`map_h_${i}`]).trim(); const t = String(input[`map_t_${i}`] ?? '').trim();
    if (h) { if (t === 'auto') delete out[h]; else out[h] = t; }
  }
  for (const [k, v] of Object.entries(out)) {
    const t = String(v ?? '').trim();
    if (String(k).length > 120 || t.length > 40) fail(400, 'A mapping header or target is too long');
    if (t !== '' && t !== 'ignore' && !/^cf:\d+$/.test(t) && !Object.values(TABS).some(tb => tb.cols[t])) fail(400, `Unknown column "${t.slice(0, 40)}" in the mapping`);
    out[k] = t;
  }
  if (Object.keys(out).length > 200) fail(400, 'At most 200 mapped columns');
  return out;
}
async function mappingOf(scope, input) {
  let base = {};
  if (input.mapping_id) {
    const row = await one('SELECT mapping, tab FROM field_import_mappings WHERE id=? AND workspace_id=? AND project_id=?', [Number(input.mapping_id) || 0, scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Saved mapping not found');
    if (row.tab !== input.tab) fail(400, 'That saved mapping is for another tab');
    try { base = JSON.parse(row.mapping) || {}; } catch { base = {}; }
  }
  const merged = { ...base, ...mappingFrom(input) };
  return Object.keys(merged).length ? merged : null;
}
// Writes the mapped custom-field cells of one new job. A value the field refuses becomes a Job Log note (like the
// lenient Master List cells), never a rejected row.
async function fillCustom(db, jobId, cells, custom, fields, notes) {
  let n = 0;
  for (const [fid, i] of Object.entries(custom || {})) {
    const f = fields.find(x => Number(x.id) === Number(fid));
    const raw = String(cells[i] ?? '').trim();
    if (!f || !raw) continue;
    let v;
    try { v = customValueOf(f, raw); } catch (e) { if (!e.crm) throw e; notes.push(`Imported value for ${f.name}: ${raw.slice(0, 200)}`); continue; }
    if (v == null) continue;
    await db.run('INSERT INTO field_job_custom_values (job_id, field_id, value) VALUES (?,?,?) ON DUPLICATE KEY UPDATE value=VALUES(value)', [jobId, f.id, v]);
    n++;
  }
  return n;
}
function customValueOf(field, s) {
  switch (field.kind) {
    case 'number': { const x = Number(s.replace(/[$,]/g, '')); if (!Number.isFinite(x)) fail(400, `${field.name} must be a number`); return String(x); }
    case 'date': return dateOf(s, field.name);
    case 'select': { const opt = (field.options || []).find(o => o.toLowerCase() === s.toLowerCase()); if (!opt) fail(400, `${field.name} must be one of its options`); return opt; }
    case 'checkbox': return /^(1|true|yes|y|x|on)$/i.test(s) ? '1' : '0';
    default: return str(s, { max: 2000, label: field.name });
  }
}
export async function listMappings(scope, tab = '') {
  const rows = await q(`SELECT id, tab, name, mapping, updated_at FROM field_import_mappings WHERE workspace_id=? AND project_id=?${tab ? ' AND tab=?' : ''} ORDER BY tab, name LIMIT 200`, [scope.workspaceId, scope.projectId, ...(tab ? [tab] : [])]);
  return rows.map(r => { let m = {}; try { m = JSON.parse(r.mapping) || {}; } catch { m = {}; } return { id: Number(r.id), tab: r.tab, name: r.name, mapping: m, columns: Object.keys(m).length, updated_at: r.updated_at }; });
}
export async function saveMapping(scope, input) {
  if (!TABS[input.tab]) fail(400, 'tab must be customers, master, costing, ap or ar');
  const name = str(input.mapping_name ?? input.name, { max: 80, min: 1, label: 'Mapping name' });
  const mapping = mappingFrom(input);
  if (!Object.keys(mapping).length) fail(400, 'Map at least one column before saving');
  await q(`INSERT INTO field_import_mappings (workspace_id, project_id, tab, name, mapping, created_by) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE mapping=VALUES(mapping), updated_at=CURRENT_TIMESTAMP(3)`, [scope.workspaceId, scope.projectId, input.tab, name, JSON.stringify(mapping), scope.userId ?? null]);
  const row = await one('SELECT id FROM field_import_mappings WHERE workspace_id=? AND project_id=? AND tab=? AND name=?', [scope.workspaceId, scope.projectId, input.tab, name]);
  return { id: Number(row.id), tab: input.tab, name, columns: Object.keys(mapping).length };
}
export async function deleteMapping(scope, input) {
  const r = await q('DELETE FROM field_import_mappings WHERE id=? AND workspace_id=? AND project_id=?', [Number(input.mapping_id) || 0, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Saved mapping not found');
  return { id: Number(input.mapping_id), deleted: true };
}
// The rejected rows of a report as a table for ?format=csv (src/util/csv.js toCsv: formula guard on every cell).
export function rejectedTable(report) {
  const header = report?.header || [];
  const columns = [{ key: 'row', label: 'Sheet row' }, ...header.map((h, i) => ({ key: `c${i}`, label: h || `Column ${i + 1}` })), { key: 'error', label: 'Why it was rejected' }];
  const rows = (report?.rows || []).filter(r => r.disposition === 'rejected').map(r => ({ row: r.row, ...Object.fromEntries(header.map((_, i) => [`c${i}`, (r.cells || [])[i] ?? ''])), error: r.error || '' }));
  return { title: 'Rejected rows', columns, rows, rowActions: false };
}
// ---- end r13-field ----


// Shared with the two-way Sheet sync (src/field/sheet-sync.js): the same header aliases and lenient row rules.
export { TABS, repairMaster, arLine, phoneOf, AR_MARK };
export const previewSheetImport = (scope, input) => run(scope, input, false);
export const applySheetImport = (scope, input) => run(scope, input, true);
