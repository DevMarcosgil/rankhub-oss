// src/books/bank-import.js — Books PR 4: preview and commit of a pasted or chosen CSV / OFX statement into
// books_bank_lines (migration 225). The statement is untrusted text; src/books/bank-parse.js owns the parsing rules.
//   previewImport  reads only. Parses, flags each line new / duplicate, totals what would land. Nothing is written.
//   commitImport   parses AGAIN from the posted text (never from a preview the browser sends back), then in one
//                  transaction records the import and inserts the new lines. A line whose dedupe_key exists is counted
//                  as a duplicate and skipped, so the same file twice, or two overlapping statements, add each line once.
//                  The same file (sha256 of the normalised text) twice is refused outright with 409.
//   deleteImport   removes an import whose lines are all New or Excluded, so a wrong mapping or sign can be redone.
//   An import never posts to the ledger and never changes a line's status: lines arrive as 'new' for the review queue.
//   The one exception is a rule with auto_add=1 (src/books/bank-rules.js, src/books/bank-review.js addInTx), which
//   posts the matching line through the same code as Add inside this transaction.
//   The file itself is not stored anywhere: only the parsed lines, the mapping and the hash.
import { q, one } from '../db.js';
import { tx, fail, activity, idOf } from '../crm/store.js';
import { todayIso } from './ledger.js';
import { bankAccountOf } from './bank-accounts.js';
import { parseStatement, addDedupeKeys, fileHash, cleanText, MAPPING_FIELDS, BankParseError } from './bank-parse.js';
import { activeRules, firstMatch } from './bank-rules.js';
import { addInTx } from './bank-review.js';

const reader = { all: q, get: one };
const dayOf = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const plusDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// The mapping posted by the import form: map_date, map_payee, ... (blank = none), map_date_format, map_flip, has_header.
export function mappingFromInput(input) {
  const m = {};
  const explicit = MAPPING_FIELDS.some((k) => input[`map_${k}`] !== undefined);
  if (explicit) { m._explicit = true; for (const k of MAPPING_FIELDS) m[k] = input[`map_${k}`] ?? ''; }
  if (input.map_date_format !== undefined) m.date_format = String(input.map_date_format);
  if (input.map_flip !== undefined) m.flip = input.map_flip;
  if (input.has_header !== undefined) m.has_header = input.has_header;
  return m;
}

// text -> parsed statement with dedupe keys. Lines dated more than two days in the future (a typo, or the wrong date
// format) move to errors so a whole statement read month/day as day/month is caught before it lands.
function parseFor(bank, input, today) {
  let parsed;
  try { parsed = parseStatement(input.text, { format: String(input.format || 'auto'), mapping: mappingFromInput(input) }); } catch (e) {
    if (e instanceof BankParseError) fail(400, e.message);
    throw e;
  }
  const limit = plusDays(today, 2);
  const keep = [];
  for (const r of parsed.rows) {
    if (r.posted_on > limit) parsed.errors.push({ line_no: r.line_no, message: `Dated ${r.posted_on}, in the future. Check the date format.`, raw: cleanText(`${r.payee} ${r.amount_cents}`, 120) });
    else keep.push(r);
  }
  parsed.rows = addDedupeKeys(Number(bank.id), keep, { format: parsed.format });
  parsed.errors.sort((a, b) => a.line_no - b.line_no);
  return parsed;
}

async function existingKeys(db, scope, bankId, rows) {
  const have = new Set();
  const keys = [...new Set(rows.map((r) => r.dedupe_key))];
  for (let i = 0; i < keys.length; i += 500) {
    const part = keys.slice(i, i + 500);
    const got = await db.all(`SELECT dedupe_key FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND dedupe_key IN (${part.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, bankId, ...part]);
    for (const g of got) have.add(g.dedupe_key);
  }
  return have;
}

export async function previewImport(scope, input, { today = todayIso() } = {}) {
  const bank = await bankAccountOf(reader, scope, input.bank_account_id, { activeOnly: true });
  const parsed = parseFor(bank, input, today);
  const have = await existingKeys(reader, scope, Number(bank.id), parsed.rows);
  const seen = new Set();
  const rows = parsed.rows.map((r) => {
    const dup = have.has(r.dedupe_key) || seen.has(r.dedupe_key);
    seen.add(r.dedupe_key);
    return { line_no: r.line_no, posted_on: r.posted_on, amount_cents: Number(r.amount_cents), payee: r.payee, memo: r.memo, fitid: r.fitid, status: dup ? 'duplicate' : 'new' };
  });
  const fresh = rows.filter((r) => r.status === 'new');
  const prior = await reader.get('SELECT id, created_at FROM books_bank_imports WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND sha256=?', [scope.workspaceId, scope.projectId, bank.id, fileHash(input.text)]);
  const dates = rows.map((r) => r.posted_on).sort();
  return {
    format: parsed.format, header: parsed.header, mapping: parsed.mapping, bank: { id: Number(bank.id), name: bank.name, kind: bank.kind },
    counts: { read: rows.length, new: fresh.length, duplicate: rows.length - fresh.length, unreadable: parsed.errors.length, zero: parsed.skipped },
    money_in_cents: fresh.filter((r) => r.amount_cents > 0).reduce((s, r) => s + r.amount_cents, 0),
    money_out_cents: fresh.filter((r) => r.amount_cents < 0).reduce((s, r) => s + r.amount_cents, 0),
    first_date: dates[0] || null, last_date: dates[dates.length - 1] || null,
    ledger_balance: parsed.ledger_balance ? { cents: Number(parsed.ledger_balance.cents), as_of: parsed.ledger_balance.as_of } : null,
    already_imported: prior ? { id: Number(prior.id), at: prior.created_at } : null,
    sample: rows.slice(0, 40), errors: parsed.errors.slice(0, 40), errors_total: parsed.errors.length,
  };
}

const rulesFor = (scope, db) => activeRules(scope, db);
const suggest = (rules, line) => firstMatch(rules, line);
// A rule with auto_add=1 (books.close set it): the line posts through the same code as Add, inside this transaction.
// A refusal the ledger raises before writing (not started, closed period, inactive account) leaves the line new with
// its suggestion; the import still lands. Only crm refusals are caught: a database error still rolls the import back.
async function autoAdd(db, scope, bank, lineId, rule) {
  const line = await db.get('SELECT * FROM books_bank_lines WHERE id=? AND project_id=? FOR UPDATE', [lineId, scope.projectId]);
  try {
    await addInTx(db, scope, line, { account_id: rule.account_id, contact_id: Number(rule.contact_id) || null, job_id: Number(rule.job_id) || null, by_rule: Number(rule.id) }, { mayOverride: false });
    return true;
  } catch (e) {
    if (!e.crm) throw e;
    return false;
  }
}

export async function commitImport(scope, input, { today = todayIso() } = {}) {
  const filename = cleanText(String(input.filename || '').split(/[\\/]/).pop(), 255);
  const skipErrors = ['1', 'true', 'on', 'yes'].includes(String(input.skip_errors ?? '').toLowerCase());
  return tx(async (db) => {
    const bank = await bankAccountOf(db, scope, input.bank_account_id, { lock: true, activeOnly: true });
    const parsed = parseFor(bank, input, today);
    if (parsed.errors.length && !skipErrors) fail(400, `${parsed.errors.length} line(s) could not be read (first: line ${parsed.errors[0].line_no}, ${parsed.errors[0].message}). Fix the mapping, or tick "Import the readable lines and skip the rest".`);
    if (!parsed.rows.length) fail(400, 'Nothing to import: the statement has no readable lines');
    const sha = fileHash(input.text);
    const prior = await db.get('SELECT id, created_at FROM books_bank_imports WHERE project_id=? AND bank_account_id=? AND sha256=?', [scope.projectId, bank.id, sha]);
    if (prior) fail(409, `This exact file was already imported (import #${prior.id}, ${dayOf(prior.created_at)}). Nothing was added. If that import used the wrong mapping or sign, Delete that import under Past imports and import the file again.`);
    const imp = await db.run('INSERT INTO books_bank_imports (workspace_id, project_id, bank_account_id, filename, format, mapping, rows_total, imported_by, sha256) VALUES (?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, bank.id, filename, parsed.format, JSON.stringify(parsed.mapping), parsed.rows.length + parsed.errors.length + parsed.skipped, scope.userId ?? null, sha]);
    const importId = Number(imp.insertId);
    const rules = await rulesFor(scope, db);
    let added = 0; let dup = 0; let auto = 0;
    for (const r of parsed.rows) {
      const hit = suggest(rules, { ...r, bank_account_id: Number(bank.id) });
      let ins;
      try {
        ins = await db.run('INSERT INTO books_bank_lines (workspace_id, project_id, bank_account_id, import_id, posted_on, amount_cents, payee, memo, fitid, dedupe_key, rule_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          [scope.workspaceId, scope.projectId, bank.id, importId, r.posted_on, r.amount_cents.toString(), r.payee, r.memo, r.fitid, r.dedupe_key, hit ? Number(hit.id) : 0]);
        added += 1;
      } catch (e) {
        if (e.code !== 'ER_DUP_ENTRY') throw e;
        dup += 1;
        continue;
      }
      if (hit && Number(hit.auto_add) && await autoAdd(db, scope, bank, Number(ins.insertId), hit)) auto += 1;
    }
    const skipped = parsed.errors.length + parsed.skipped;
    await db.run('UPDATE books_bank_imports SET rows_new=?, rows_dup=?, rows_skipped=?, rows_auto_added=? WHERE id=?', [added, dup, skipped, auto, importId]);
    await activity(db, scope, 'books.bank.imported', importId, `${bank.name}: ${added} new, ${dup} duplicate, ${skipped} skipped${auto ? `, ${auto} added by rule` : ''} from ${filename || parsed.format}`);
    return { import_id: importId, bank_account_id: Number(bank.id), rows_new: added, rows_dup: dup, rows_skipped: skipped, rows_auto_added: auto };
  });
}

// Delete an import (books.edit): the way out of a wrong mapping or a missed "Flip the sign". Its lines that are New or
// Excluded (nothing posted) are deleted with the import row, so the same file, or a corrected one, imports again in
// full. A line that is matched or added settles a ledger entry: the delete is refused until it is undone on Review
// (Undo reverses what Add or a rule posted). Nothing is ever posted or reversed here.
export async function deleteImport(scope, input) {
  return tx(async (db) => {
    const row = await db.get('SELECT * FROM books_bank_imports WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.import_id ?? input.id, 'Import'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Import not found in this book');
    const bank = await bankAccountOf(db, scope, row.bank_account_id, { lock: true });
    const ls = await db.all('SELECT id, status FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND import_id=? ORDER BY id FOR UPDATE', [scope.workspaceId, scope.projectId, row.id]);
    const reviewed = ls.filter((l) => l.status !== 'new' && l.status !== 'excluded');
    if (reviewed.length) fail(409, `${reviewed.length} line(s) from this import are matched or added. Undo them on Books › Bank › Review first; nothing was deleted.`);
    if (ls.length) await db.run(`DELETE FROM books_bank_lines WHERE project_id=? AND import_id=? AND status IN ('new','excluded') AND id IN (${ls.map(() => '?').join(',')})`, [scope.projectId, row.id, ...ls.map((l) => l.id)]);
    await db.run('DELETE FROM books_bank_imports WHERE id=? AND project_id=?', [row.id, scope.projectId]);
    await activity(db, scope, 'books.bank.import_deleted', Number(row.id), `${bank.name}: import #${row.id}${row.filename ? ` (${row.filename})` : ''} deleted with ${ls.length} line(s); nothing was posted or reversed`);
    return { import_id: Number(row.id), bank_account_id: Number(bank.id), lines_deleted: ls.length };
  });
}

export async function listImports(scope, bankId, db = reader) {
  const rows = await db.all('SELECT i.id, i.filename, i.format, i.rows_total, i.rows_new, i.rows_dup, i.rows_skipped, i.rows_auto_added, i.created_at, u.name AS user_name, u.email AS user_email FROM books_bank_imports i LEFT JOIN users u ON u.id=i.imported_by WHERE i.workspace_id=? AND i.project_id=? AND i.bank_account_id=? ORDER BY i.id DESC LIMIT 50', [scope.workspaceId, scope.projectId, Number(bankId)]);
  return rows.map((r) => ({ id: Number(r.id), filename: r.filename, format: r.format, rows_total: Number(r.rows_total), rows_new: Number(r.rows_new), rows_dup: Number(r.rows_dup), rows_skipped: Number(r.rows_skipped), rows_auto_added: Number(r.rows_auto_added), at: r.created_at, who: r.user_name || r.user_email || '' }));
}

// Books PR 4 Task 7: the import page shows the cap.
export { MAX_TEXT_BYTES } from './bank-parse.js';
