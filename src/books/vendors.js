// src/books/vendors.js — Books PR 5: the vendors of a book (spec "Data model" books_vendors; "Bills": due_date = invoice
// date + the vendor's terms_days). Every bill (field_ap, field_company_expenses) names its vendor by vendor_id; the
// supplier text stays on the row for the sheet sync and the job page. resolveVendor is the one find-or-create used by
// every writer (job page, chat, sheet, import, receipts, Add bill), so one supplier typed three ways is one vendor (the
// database collation folds case; the name is trimmed). 1099 fields and the dated threshold: Books PR 6a (migration 230).
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { visibleJobIds } from '../field/job-access.js';

export const DEFAULT_TERMS_DAYS = 30;
export const MAX_TERMS_DAYS = 365;
export const EXPIRY_WARN_DAYS = 30;
const big = (v) => (v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]));
const day = (v) => { if (v == null || v === '') return null; if (v instanceof Date) return v.toISOString().slice(0, 10); const s = String(v).slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
const W = (s) => [s.workspaceId, s.projectId];

// Books PR 6a (spec Decision 7a): the 1099 reporting threshold is dated. Read 2026-10-11 on irs.gov "Am I required to file
// a Form 1099 or other information return?": "For payments made before 2026, the reporting threshold is $600. For
// payments made in 2026, the reporting threshold is $2,000. For payments made after 2026, see Pub. 1099 for the
// inflation-adjusted reporting threshold." Cents by calendar year of payment; every year before 2025 is $600 too.
export const THRESHOLD_SOURCE = 'https://www.irs.gov/businesses/small-businesses-self-employed/am-i-required-to-file-a-form-1099-or-other-information-return';
export const THRESHOLDS = { 2025: 60000n, 2026: 200000n };
export function thresholdFor(year) {
  const y = Number(year);
  const years = Object.keys(THRESHOLDS).map(Number).sort((a, b) => a - b);
  const base = { year: y, source_url: THRESHOLD_SOURCE, confirmed: true, note: '' };
  if (y <= years[0]) return { ...base, cents: THRESHOLDS[years[0]] };
  if (THRESHOLDS[y] != null) return { ...base, cents: THRESHOLDS[y] };
  const lastYear = years[years.length - 1];
  return { ...base, cents: THRESHOLDS[lastYear], confirmed: false, note: `No ${y} figure is on file, so the ${lastYear} threshold is shown. For payments made after 2026 the IRS publishes an inflation-adjusted threshold in Publication 1099.` };
}
const lastOf = (v) => (Array.isArray(v) ? v[v.length - 1] : v); // a form's hidden 0 + checkbox 1 arrive as ['0', '1']
function last4In(v) {
  const s = String(lastOf(v) ?? '').trim();
  if (!s) return '';
  if (!/^\d{4}$/.test(s)) fail(400, 'Type only the last 4 digits of the tax ID. RankHub never stores a full SSN or EIN.');
  return s;
}
// A W-9 is a file in this project's Documents that this login could open there: not in Trash (archived_at), not an
// owner-only file unless the login is the owner or an admin (src/field/documents.js canRead), and for an assigned-only
// login on one of its jobs or on no job. The vendor's current W-9 posted back unchanged always stays, and a blank posted
// over a current W-9 this login cannot see keeps it too: its form had no way to show that file, so saving the phone
// number must not unlink it.
export const W9_LIVE = '(SELECT COUNT(*) FROM field_documents wd WHERE wd.id=v.w9_document_id AND wd.project_id=v.project_id AND wd.archived_at IS NULL)';
async function docViewer(scope) {
  const u = await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId ?? 0, scope.workspaceId]);
  return { ids: await visibleJobIds(scope), owner: !scope.userId || (!!u && (u.role === 'owner' || u.role === 'admin')) };
}
const canSee = (who, d) => !!d && (who.owner || d.access !== 'owner') && (!who.ids || d.job_id == null || who.ids.has(Number(d.job_id)));
async function documentOf(db, scope, raw, current = 0) {
  const v = lastOf(raw);
  const cur = Number(current) || 0;
  const blank = v == null || String(v).trim() === '' || Number(v) === 0;
  if (cur && !blank && Number(v) === cur) return cur;
  const who = await docViewer(scope);
  if (blank) {
    if (!cur) return 0;
    const held = await db.get('SELECT id, job_id, access FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [cur, ...W(scope)]);
    return held && !canSee(who, held) ? cur : 0;
  }
  const d = await db.get('SELECT id, job_id, access, archived_at FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [idOf(v, 'Document'), ...W(scope)]);
  if (!d || !canSee(who, d)) fail(404, 'That W-9 document is not in this project');
  if (d.archived_at != null) fail(409, 'That W-9 is in Trash in Documents. Restore it there first, or pick another file.');
  return Number(d.id);
}
// The W-9 picker: files this login could open in Documents, not in Trash (newest 200). The vendor's current W-9 is always
// an option so the form posts it back: by name when this login could open it, else as "on file" with no name.
export async function documentChoices(scope, keepId = 0) {
  const who = await docViewer(scope);
  const keep = Number(keepId) || 0;
  const list = await q(`SELECT id, name, job_id, access FROM field_documents WHERE workspace_id=? AND project_id=? AND archived_at IS NULL${who.owner ? '' : " AND access <> 'owner'"} ORDER BY id DESC LIMIT 200`, W(scope));
  const out = list.filter((d) => canSee(who, d)).map((d) => ({ id: Number(d.id), name: d.name }));
  if (keep && !out.some((d) => d.id === keep)) {
    const d = await one('SELECT id, name, job_id, access, archived_at FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [keep, ...W(scope)]);
    if (d) out.unshift({ id: keep, name: !canSee(who, d) ? 'The W-9 on file (your role cannot open it)' : d.archived_at != null ? `${d.name} (in Trash)` : d.name, locked: !canSee(who, d) });
  }
  return out;
}

export function addDays(iso, n) {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + Number(n) * 86400000).toISOString().slice(0, 10);
}
export function dueDateFor(invoiceDate, termsDays) {
  const d = day(invoiceDate);
  if (!d) return null;
  const n = Number(termsDays);
  return addDays(d, termsDays != null && Number.isInteger(n) && n >= 0 ? n : DEFAULT_TERMS_DAYS);
}
function dayIn(v, label) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T12:00:00Z`))) fail(400, `${label} looks like 2026-03-31`);
  return s;
}
function termsIn(v) {
  if (v == null || String(v).trim() === '') return DEFAULT_TERMS_DAYS;
  const n = Number(String(v).trim());
  if (!Number.isInteger(n) || n < 0 || n > MAX_TERMS_DAYS) fail(400, `Terms are 0 to ${MAX_TERMS_DAYS} days`);
  return n;
}
// A W-9 counts as on file when the vendor links one and (when the row carries w9_live) that file is not in Trash.
export const w9OnFile = (v) => !!Number(v.w9_document_id) && (v.w9_live === undefined || Number(v.w9_live) > 0);
// COI / license: expired (high) or expiring within 30 days (medium). No date, no flag.
export function vendorFlags(v, today) {
  const out = [];
  const soon = addDays(today, EXPIRY_WARN_DAYS);
  for (const [col, key, word] of [['coi_expires_on', 'coi', 'Insurance certificate'], ['license_expires_on', 'license', 'License']]) {
    const d = day(v[col]);
    if (!d) continue;
    if (d < today) out.push({ key: `${key}_expired`, label: `${word} expired ${d}`, severity: 'high' });
    else if (d <= soon) out.push({ key: `${key}_expiring`, label: `${word} expires ${d}`, severity: 'medium' });
  }
  if (Number(v.track_1099) && !w9OnFile(v)) out.push({ key: 'w9_missing', label: 'W-9 not on file (marked for 1099)', severity: 'medium' });
  return out;
}
// An expense account of this book (COGS and overhead are both type 'expense' in the charts), active.
export async function expenseAccountOf(db, scope, raw) {
  const id = idOf(raw, 'Account');
  const a = await db.get('SELECT id, type, active FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=?', [id, ...W(scope)]);
  if (!a || a.type !== 'expense') fail(400, 'Pick an expense account of this book');
  if (!Number(a.active)) fail(409, 'That expense account is inactive; reactivate it on Books › Accounts');
  return Number(a.id);
}
// By id (must be this book's), else by name: INSERT IGNORE then read back, so two writers racing on one new name both
// get the same row. The read-back is a locking read: under REPEATABLE READ a plain read uses the transaction's snapshot,
// which misses a row another writer committed after it (the INSERT IGNORE is then ignored and the plain read finds none). A blank name returns null (the caller's own "Supplier is required" applies).
export async function resolveVendor(db, scope, { vendor_id, supplier } = {}) {
  if (vendor_id != null && String(vendor_id).trim() !== '' && Number(vendor_id) !== 0) {
    const v = await db.get('SELECT * FROM books_vendors WHERE id=? AND workspace_id=? AND project_id=?', [idOf(vendor_id, 'Vendor'), ...W(scope)]);
    if (!v) fail(404, 'Vendor not found in this book');
    return v;
  }
  const name = String(supplier ?? '').trim().slice(0, 120);
  if (!name) return null;
  try {
    await db.run('INSERT IGNORE INTO books_vendors (workspace_id, project_id, name) VALUES (?,?,?)', [...W(scope), name]);
    return await db.get('SELECT * FROM books_vendors WHERE workspace_id=? AND project_id=? AND name=? LOCK IN SHARE MODE', [...W(scope), name]);
  } catch (e) {
    // MariaDB 11.8 (production) runs with innodb_snapshot_isolation=ON: a locking read of a vendor another writer
    // committed after this transaction's snapshot fails with ER_CHECKREAD (1020) instead of returning it (MySQL 8 returns
    // it). The row is committed, so read it on a fresh connection; a vendor is find-or-create, so nothing is lost.
    if (!(e && (e.errno === 1020 || e.code === 'ER_CHECKREAD'))) throw e;
    await q('INSERT IGNORE INTO books_vendors (workspace_id, project_id, name) VALUES (?,?,?)', [...W(scope), name]);
    return one('SELECT * FROM books_vendors WHERE workspace_id=? AND project_id=? AND name=?', [...W(scope), name]);
  }
}

const FIELDS = { company: 120, email: 254, phone: 40, address: 255, license_no: 60, note: 500 };
async function fieldsOf(db, scope, input, { create, current = null }) {
  const sets = {};
  if (create || input.name !== undefined) sets.name = str(input.name, { max: 120, min: 1, label: 'Vendor name' });
  for (const [k, max] of Object.entries(FIELDS)) if (input[k] !== undefined) sets[k] = str(input[k], { max, label: k.replace('_', ' ') });
  if (input.terms_days !== undefined || create) sets.terms_days = termsIn(input.terms_days);
  if (input.default_account_id !== undefined) sets.default_account_id = String(input.default_account_id).trim() === '' || Number(input.default_account_id) === 0 ? 0 : await expenseAccountOf(db, scope, input.default_account_id);
  if (input.coi_expires_on !== undefined) sets.coi_expires_on = dayIn(input.coi_expires_on, 'Insurance certificate expiry');
  if (input.license_expires_on !== undefined) sets.license_expires_on = dayIn(input.license_expires_on, 'License expiry');
  if (input.coi_document_id !== undefined) sets.coi_document_id = String(input.coi_document_id).trim() === '' ? 0 : idOf(input.coi_document_id, 'Document');
  // Books PR 6a: 1099 tracking. Only the last 4 digits of a tax ID are ever stored.
  if (input.track_1099 !== undefined) sets.track_1099 = /^(1|true|on|yes)$/i.test(String(lastOf(input.track_1099) ?? '')) ? 1 : 0;
  if (input.tax_id_last4 !== undefined) sets.tax_id_last4 = last4In(input.tax_id_last4);
  if (input.w9_document_id !== undefined) sets.w9_document_id = await documentOf(db, scope, input.w9_document_id, current ? current.w9_document_id : 0);
  return sets;
}
const dup = (e, name) => { if (e && e.code === 'ER_DUP_ENTRY') fail(409, `A vendor named "${name}" already exists in this book`); throw e; };

export async function createVendor(scope, input) {
  return tx(async (db) => {
    const f = await fieldsOf(db, scope, input, { create: true });
    const cols = Object.keys(f);
    let r;
    try { r = await db.run(`INSERT INTO books_vendors (workspace_id, project_id, ${cols.join(', ')}) VALUES (?,?,${cols.map(() => '?').join(',')})`, [...W(scope), ...cols.map((c) => f[c])]); } catch (e) { dup(e, f.name); }
    await activity(db, scope, 'books.vendor.created', r.insertId, f.name);
    return { id: Number(r.insertId) };
  });
}
export async function updateVendor(scope, input) {
  return tx(async (db) => {
    const v = await db.get('SELECT * FROM books_vendors WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.id, 'Vendor'), ...W(scope)]);
    if (!v) fail(404, 'Vendor not found in this book');
    const f = await fieldsOf(db, scope, input, { create: false, current: v });
    const cols = Object.keys(f);
    if (!cols.length) return { id: Number(v.id) };
    try { await db.run(`UPDATE books_vendors SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE id=?`, [...cols.map((c) => f[c]), v.id]); } catch (e) { dup(e, f.name); }
    await activity(db, scope, 'books.vendor.updated', v.id, `${v.name}: ${cols.join(', ')}`);
    return { id: Number(v.id) };
  });
}
export async function setArchived(scope, input) {
  const on = /^(1|true|on|yes)$/i.test(String(input.archived ?? ''));
  return tx(async (db) => {
    const v = await db.get('SELECT * FROM books_vendors WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.id, 'Vendor'), ...W(scope)]);
    if (!v) fail(404, 'Vendor not found in this book');
    await db.run(`UPDATE books_vendors SET archived_at=${on ? 'NOW(3)' : 'NULL'} WHERE id=?`, [v.id]);
    await activity(db, scope, on ? 'books.vendor.archived' : 'books.vendor.restored', v.id, v.name);
    return { id: Number(v.id), archived: on };
  });
}

// Open = what is still owed, by the rule the ledger posts (and src/books/open-items.js lists): a job bill on a live job
// owes amount - paid; a company expense owes amount - paid while unpaid, nothing when paid on or before its invoice date
// (one [both] entry, never in A/P), and amount - paid when paid later (Task 3's expense_payment). A credit counts negative.
// Paid YTD = payments dated in the calendar year of asOf, up to asOf. Both company-wide, so null for an assigned-only login.
export const EXPENSE_SIGN_SQL = (e) => `(CASE WHEN ${e}.kind='credit' THEN -1 ELSE 1 END)`;
export const EXPENSE_OPEN_SQL = (e) => `${EXPENSE_SIGN_SQL(e)} * (CASE WHEN ${e}.paid_at IS NULL THEN COALESCE(${e}.amount_cents,0) - COALESCE(${e}.paid_cents,0)
  WHEN ${e}.invoice_date IS NULL OR ${e}.paid_at <= ${e}.invoice_date THEN 0 ELSE COALESCE(${e}.amount_cents,0) - COALESCE(${e}.paid_cents, ${e}.amount_cents, 0) END)`;
const OPEN_AP = '(SELECT COALESCE(SUM(a.amount_cents - COALESCE(a.paid_cents,0)),0) FROM field_ap a JOIN field_jobs j ON j.id=a.job_id AND j.deleted_at IS NULL WHERE a.vendor_id=v.id AND a.project_id=v.project_id)';
const OPEN_EX = `(SELECT COALESCE(SUM(${EXPENSE_OPEN_SQL('e')}),0) FROM field_company_expenses e WHERE e.vendor_id=v.id AND e.project_id=v.project_id)`;
const PAID_AP = '(SELECT COALESCE(SUM(COALESCE(a.paid_cents,0)),0) FROM field_ap a WHERE a.vendor_id=v.id AND a.project_id=v.project_id AND a.paid_at >= ? AND a.paid_at <= ?)';
const PAID_EX = "(SELECT COALESCE(SUM((CASE WHEN e.kind='credit' THEN -1 ELSE 1 END) * COALESCE(e.paid_cents, e.amount_cents, 0)),0) FROM field_company_expenses e WHERE e.vendor_id=v.id AND e.project_id=v.project_id AND e.paid_at >= ? AND e.paid_at <= ?)";
const COUNT = '((SELECT COUNT(*) FROM field_ap a WHERE a.vendor_id=v.id AND a.project_id=v.project_id) + (SELECT COUNT(*) FROM field_company_expenses e WHERE e.vendor_id=v.id AND e.project_id=v.project_id))';
const vendorOut = (v, today) => ({
  id: Number(v.id), name: v.name, company: v.company, email: v.email, phone: v.phone, address: v.address, terms_days: Number(v.terms_days),
  default_account_id: Number(v.default_account_id) || null, coi_document_id: Number(v.coi_document_id) || null, coi_expires_on: day(v.coi_expires_on),
  license_no: v.license_no, license_expires_on: day(v.license_expires_on), note: v.note, archived: v.archived_at != null, flags: vendorFlags(v, today),
  track_1099: !!Number(v.track_1099), tax_id_last4: v.tax_id_last4 || '', w9_document_id: Number(v.w9_document_id) || null, w9_on_file: w9OnFile(v), // Books PR 6a
});

export async function listVendors(scope, { search = '', archived = '', asOf = new Date().toISOString().slice(0, 10) } = {}) {
  const restricted = !!(await visibleJobIds(scope));
  const from = `${asOf.slice(0, 4)}-01-01`;
  let where = 'v.workspace_id=? AND v.project_id=? AND v.archived_at IS ' + (/^(1|true|on|yes)$/i.test(String(archived)) ? 'NOT NULL' : 'NULL');
  const args = [from, asOf, from, asOf, ...W(scope)];
  const s = String(search || '').trim().slice(0, 80);
  if (s) { where += ' AND (v.name LIKE ? OR v.company LIKE ? OR v.email LIKE ?)'; const like = `%${s}%`; args.push(like, like, like); }
  const list = await q(`SELECT v.*, ${W9_LIVE} AS w9_live, ${COUNT} AS bills, (${OPEN_AP} + ${OPEN_EX}) AS open_cents, (${PAID_AP} + ${PAID_EX}) AS paid_cents FROM books_vendors v WHERE ${where} ORDER BY v.name LIMIT 1000`, args);
  return {
    restricted,
    rows: list.map((v) => ({ ...vendorOut(v, asOf), bills: Number(v.bills), open_cents: restricted ? null : Number(big(v.open_cents)), paid_ytd_cents: restricted ? null : Number(big(v.paid_cents)) })),
  };
}

export async function getVendor(scope, id, { asOf = new Date().toISOString().slice(0, 10) } = {}) {
  const v = await one(`SELECT v.*, ${W9_LIVE} AS w9_live FROM books_vendors v WHERE v.id=? AND v.workspace_id=? AND v.project_id=?`, [idOf(id, 'Vendor'), ...W(scope)]);
  if (!v) fail(404, 'Vendor not found in this book');
  const ids = await visibleJobIds(scope);
  const restricted = !!ids;
  const from = `${asOf.slice(0, 4)}-01-01`;
  const ap = await q(`SELECT 'ap' AS bill_kind, a.id, a.job_id, j.job_code, a.invoice_no, a.invoice_date, a.due_date, a.amount_cents, a.paid_at, a.paid_cents, a.kind, a.approval
    FROM field_ap a JOIN field_jobs j ON j.id=a.job_id AND j.deleted_at IS NULL WHERE a.vendor_id=? AND a.workspace_id=? AND a.project_id=? ORDER BY a.invoice_date DESC, a.id DESC LIMIT 500`, [v.id, ...W(scope)]);
  const ex = restricted ? [] : await q(`SELECT 'expense' AS bill_kind, e.id, NULL AS job_id, '' AS job_code, e.invoice_no, e.invoice_date, e.due_date, e.amount_cents, e.paid_at, e.paid_cents, e.kind, e.approval
    FROM field_company_expenses e WHERE e.vendor_id=? AND e.workspace_id=? AND e.project_id=? ORDER BY e.invoice_date DESC, e.id DESC LIMIT 500`, [v.id, ...W(scope)]);
  const bills = [...ap.filter((b) => !restricted || ids.has(Number(b.job_id))), ...ex].map((b) => ({
    bill_kind: b.bill_kind, id: Number(b.id), job_id: b.job_id == null ? null : Number(b.job_id), job_code: b.job_code || '', invoice_no: b.invoice_no || '',
    invoice_date: day(b.invoice_date), due_date: day(b.due_date), amount_cents: b.amount_cents == null ? null : Number(b.amount_cents),
    paid_at: day(b.paid_at), paid_cents: b.paid_cents == null ? null : Number(b.paid_cents), kind: b.kind, approval: b.approval,
  }));
  let open = null; let paid = null;
  if (!restricted) {
    const r = await one(`SELECT (${OPEN_AP} + ${OPEN_EX}) AS open_cents, (${PAID_AP} + ${PAID_EX}) AS paid_cents FROM books_vendors v WHERE v.id=?`, [from, asOf, from, asOf, v.id]);
    open = Number(big(r.open_cents)); paid = Number(big(r.paid_cents));
  }
  // A bill stored with no amount (a blank sheet row; migration 086 allows it) counts as a bill and adds 0 to Open. Say so.
  const unpriced = bills.filter((b) => b.amount_cents == null).length;
  const flags = vendorFlags(v, asOf);
  if (unpriced) flags.push({ key: 'bill_missing_amount', label: `${unpriced} bill${unpriced === 1 ? ' has' : 's have'} no amount; Open leaves ${unpriced === 1 ? 'it' : 'them'} out. Enter the amount on the bill.`, severity: 'medium' });
  return { vendor: vendorOut(v, asOf), flags, bills, unpriced_count: unpriced, open_cents: open, paid_ytd_cents: paid, restricted };
}
