// src/books/bank-sheet.js — Bank Feed: one RankHub-owned tab per bank account in the project's Google Sheet (the
// Roofing Books for Acme Roofing), kept in sync both ways (migration 233).
//
// RankHub -> sheet: every imported line of the bank account is a row. The tab is created by RankHub (header, frozen
// row, a Status dropdown, a warning-only protection on the statement columns) and grown before it is written past its end.
// Sheet -> RankHub: only the review cells (Status, Category, Job ID, Note, Match). A changed review cell is applied
// through the SAME code as the Bank Review page buttons (bank-review.js addLine / matchLine / excludeLine / undoLine:
// ledger.post, ledger.reverse, links), never raw SQL, with the permissions of the person who turned the feed on
// (books.edit; money.edit for paying a bill or expense by Match; never a closed-period override from the sheet).
// The statement cells (Line ID, Date, Money In, Money Out, Payee, Bank Memo, Suggested) are read-only from the sheet: an
// edit there is not applied; the cell is restored on the next pass and the restore is logged.
//
// Rules shared with the Roofing Books job sync (src/field/sheet-sync.js): the same Google connection and Sheets client,
// columns found BY HEADER NAME, the RankHub Line ID column as the row key (never a row number), a three-way merge per
// line against the last agreed values (base): only the side that changed moves; both changed = RankHub wins and the
// sheet's value is logged; a refused sheet edit is put back and logged; Google 429/5xx back off 60 s doubling to an hour;
// one pass per bank account at a time (advisory lock); a sheet row is never deleted (a line gone from RankHub is marked).
// Logs carry counts and line ids only. Every applied, refused, restored or conflicting edit is a crm_activity row.
import { q, one, withAdvisoryLock } from '../db.js';
import { tx, fail, activity } from '../crm/store.js';
import { registerJob, enqueue } from '../jobs.js';
import { sheetsClient, quoteTab, colLetter } from '../integrations/sheets.js';
import { parseSheetUrl, canonSheet, sheetCell, nextBackoff } from '../field/sheet-sync.js';
import * as team from '../field/team.js';
import * as review from './bank-review.js';
import { bankAccountOf } from './bank-accounts.js';

export const BANK_SHEET_JOB = 'books/bank-sheet-sync';
export const FULL_EVERY_MS = 15 * 60 * 1000;
export const STATUSES = ['new', 'added', 'matched', 'excluded'];
// [key, header, editable]. Header names are the identity of a column; their order is only where a new tab puts them.
export const COLUMNS = [
  ['line_id', 'RankHub Line ID', false], ['date', 'Date', false], ['money_in', 'Money In', false], ['money_out', 'Money Out', false],
  ['payee', 'Payee', false], ['bank_memo', 'Bank Memo', false], ['suggested', 'Suggested', false],
  ['status', 'Status', true], ['category', 'Category', true], ['job', 'Job ID', true], ['note', 'Note', true], ['match', 'Match', true],
];
export const EDITABLE = COLUMNS.filter((c) => c[2]).map((c) => c[0]);
export const READONLY = COLUMNS.filter((c) => !c[2]).map((c) => c[0]);
const KIND = { date: 'date', money_in: 'money', money_out: 'money' };
const HEADERS = COLUMNS.map((c) => c[1]);
const WIDTH = COLUMNS.length;
const cfg = { http: undefined, token: undefined, now: () => new Date() };
export function configureBankSheet(o = {}) { Object.assign(cfg, o); }
const clientFor = (workspaceId) => sheetsClient({ workspaceId, ...(cfg.http ? { http: cfg.http } : {}), ...(cfg.token ? { token: cfg.token } : {}) });
const disabledGlobally = () => process.env.SHEET_SYNC_DISABLED === '1';
const day = (v) => (v == null ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const normH = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export const defaultTitle = (bank) => `Bank Feed – ${String(bank.name || 'Bank').slice(0, 60)}${bank.last4 ? ` ...${bank.last4}` : ''}`;

// ---------------------------------------------------------------- pure: canonical values
// One line as RankHub sees it, canonical text per column. base: the draft review cells of a NEW line (a Job ID or Match
// typed with no action yet) live only in the sheet, so for a new line those come from the base and never count as an
// app change. A Note on a new line is RankHub's (books_bank_lines.note, set by review.noteLine).
export function appRow(line, base = null) {
  const amt = BigInt(String(line.amount_cents));
  const isNew = line.status === 'new';
  return {
    line_id: String(line.id), date: day(line.posted_on),
    money_in: amt > 0n ? amt.toString() : '', money_out: amt < 0n ? (-amt).toString() : '',
    payee: norm(line.payee), bank_memo: norm(line.memo), suggested: norm(line.suggested),
    status: line.status,
    category: isNew ? (base?.category || '') : norm(line.category),
    job: isNew ? (base?.job || '') : norm(line.job),
    note: norm(line.note),
    match: isNew ? (base?.match || '') : norm(line.match),
  };
}
// Sheet cell (formatted, as the sheet shows it) -> canonical text.
export function sheetCanon(key, raw) {
  const v = norm(raw);
  if (KIND[key]) return canonSheet(KIND[key], v.replace(/^-/, ''));
  if (key === 'status') return v.toLowerCase();
  if (key === 'line_id') return v.replace(/[,\s]/g, '').replace(/\.0+$/, '');
  return v;
}
// Canonical -> what is typed into the sheet (USER_ENTERED; text that would parse as a formula keeps a leading quote).
export function cellOf(key, c) {
  if (KIND[key]) return sheetCell(KIND[key], c);
  if (key === 'line_id') return c;
  const t = String(c ?? '');
  return t ? `'${t}` : ''; // always text: a payee such as 00123 or 1/2 must not turn into a number or a date
}
export const rowCells = (r) => COLUMNS.map(([k]) => cellOf(k, r[k] ?? ''));
const pickKeys = (r, keys) => Object.fromEntries(keys.map((k) => [k, r?.[k] ?? '']));
const same = (a, b, keys) => keys.every((k) => (a?.[k] ?? '') === (b?.[k] ?? ''));

// rows (2-D formatted values) -> { header (0-based), cols { key: idx }, records [{ row (1-based), id, cells {key: canon} }] }
export function parseFeed(rows) {
  let header = -1; const cols = {};
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const r = rows[i] || [];
    const found = {};
    r.forEach((h, j) => { const c = COLUMNS.find(([, name]) => normH(name) === normH(h)); if (c && found[c[0]] === undefined) found[c[0]] = j; });
    if (found.line_id !== undefined && found.status !== undefined) { header = i; Object.assign(cols, found); break; }
  }
  const records = [];
  if (header < 0) return { header, cols, records };
  for (let i = header + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const id = sheetCanon('line_id', r[cols.line_id]);
    if (!/^\d{1,18}$/.test(id)) continue; // a row the owner typed (totals, notes): not ours, never touched
    const cells = {};
    for (const [k] of COLUMNS) cells[k] = cols[k] === undefined ? undefined : sheetCanon(k, r[cols[k]]);
    records.push({ row: i + 1, id, cells });
  }
  return { header, cols, records };
}

// What a sheet edit of the review cells asks for, given RankHub's current status. Returns a list of steps, each one
// call to the review code: { op: 'undo' } | { op: 'add' } | { op: 'exclude' } | { op: 'match' }, or [] (a draft on a
// NEW line: kept in the sheet, nothing applied), or { error } for a value the sheet cannot ask for.
export function planEdit(appStatus, sheet, base) {
  const want = sheet.status === '' ? appStatus : sheet.status;
  if (!STATUSES.includes(want)) return { error: `Status "${sheet.status}" is not one of ${STATUSES.join(', ')}` };
  const changed = (k) => (sheet[k] ?? '') !== (base?.[k] ?? '');
  const toAction = (s) => (s === 'added' ? 'add' : s === 'excluded' ? 'exclude' : s === 'matched' ? 'match' : null);
  if (appStatus === 'new') {
    if (want === 'new') {
      if (sheet.category && changed('category')) return [{ op: 'add' }]; // a Category typed on a new line adds it
      return changed('note') ? [{ op: 'note' }] : []; // a Note is saved on the line; a Job ID or Match alone is a draft
    }
    return [{ op: toAction(want) }];
  }
  if (want === 'new') return [{ op: 'undo' }];
  if (want !== appStatus) return [{ op: 'undo' }, { op: toAction(want) }];
  if (['category', 'job', 'note', 'match'].some(changed)) return [{ op: 'undo' }, { op: toAction(want) }]; // re-review in place
  return [];
}

// ---------------------------------------------------------------- reading RankHub
async function settingsOf(scope, bankId) {
  return one('SELECT * FROM books_bank_sheets WHERE workspace_id=? AND project_id=? AND bank_account_id=?', [scope.workspaceId, scope.projectId, Number(bankId)]);
}
// Every line of one bank account with what its row shows. Category = the other side of the entry that settled it
// (first line not on the bank's account); Job ID = that line's job; Note = the exclude reason or the entry memo.
async function appLines(scope, bank, onlyId = 0) {
  const rows = await q(`SELECT l.id, l.posted_on, l.amount_cents, l.payee, l.memo, l.status, l.match_kind, l.note, l.journal_id,
      ra.number AS rule_number, ra.name AS rule_name, j.memo AS entry_memo,
      pa.number AS posted_number, pa.name AS posted_name, fj.job_code AS job_code
    FROM books_bank_lines l
    LEFT JOIN books_bank_rules r ON r.id=l.rule_id AND r.project_id=l.project_id
    LEFT JOIN books_accounts ra ON ra.id=r.account_id AND ra.project_id=l.project_id
    LEFT JOIN books_journal j ON j.id=l.journal_id AND j.project_id=l.project_id AND l.journal_id>0
    LEFT JOIN books_journal_lines ol ON ol.id=(SELECT x.id FROM books_journal_lines x WHERE l.journal_id>0 AND x.journal_id=l.journal_id AND x.project_id=l.project_id AND x.account_id<>? ORDER BY x.id LIMIT 1)
    LEFT JOIN books_accounts pa ON pa.id=ol.account_id AND pa.project_id=l.project_id
    LEFT JOIN field_jobs fj ON fj.id=ol.job_id AND fj.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.bank_account_id=?${onlyId ? ' AND l.id=?' : ''} ORDER BY l.posted_on, l.id`, [Number(bank.account_id), scope.workspaceId, scope.projectId, Number(bank.id), ...(onlyId ? [Number(onlyId)] : [])]);
  return rows.map((r) => ({
    id: Number(r.id), posted_on: day(r.posted_on), amount_cents: String(r.amount_cents), payee: r.payee, memo: r.memo, status: r.status,
    suggested: r.rule_number ? `${r.rule_number} ${r.rule_name}` : '',
    category: r.posted_number ? `${r.posted_number} ${r.posted_name}` : '',
    job: r.job_code || '',
    note: r.status === 'excluded' || r.status === 'new' ? (r.note || '') : (r.entry_memo || r.note || ''),
    match: r.status === 'matched' ? (r.match_kind || '') : '',
  }));
}
async function appSig(scope, bankId) {
  const r = await one('SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS m, COALESCE(MAX(reviewed_at),0) AS rv FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND bank_account_id=?', [scope.workspaceId, scope.projectId, Number(bankId)]);
  return `${r.n}:${r.m}:${r.rv instanceof Date ? r.rv.toISOString() : r.rv}`;
}
async function basesOf(sheetId) {
  const rows = await q('SELECT bank_line_id, base FROM books_bank_sheet_rows WHERE sheet_id=?', [sheetId]);
  const out = new Map();
  for (const r of rows) { try { out.set(String(r.bank_line_id), JSON.parse(r.base || '{}')); } catch { out.set(String(r.bank_line_id), {}); } }
  return out;
}
async function saveBases(st, entries) {
  for (let i = 0; i < entries.length; i += 400) {
    const part = entries.slice(i, i + 400);
    await q(`INSERT INTO books_bank_sheet_rows (sheet_id, project_id, bank_line_id, base) VALUES ${part.map(() => '(?,?,?,?)').join(',')}
      ON DUPLICATE KEY UPDATE base=VALUES(base)`, part.flatMap(([id, base]) => [st.id, st.project_id, Number(id), JSON.stringify(base)]));
  }
}

// Category text -> a book account id: "6150 Fuel", "6150" or "Fuel" (number first, then the exact name).
async function accountOf(scope, text) {
  const t = norm(text);
  const num = (t.match(/^(\d{3,6})\b/) || [])[1];
  const rows = await q('SELECT id, number, name, active FROM books_accounts WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const hit = (num && rows.find((a) => String(a.number) === num)) || rows.find((a) => a.name.toLowerCase() === t.toLowerCase()) || rows.find((a) => `${a.number} ${a.name}`.toLowerCase() === t.toLowerCase());
  if (!hit) fail(400, `Category "${t.slice(0, 60)}" is not an account of this book`);
  return Number(hit.id);
}
async function jobOf(scope, code) {
  const c = norm(code);
  if (!c) return null;
  const j = await one('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND job_code=? AND deleted_at IS NULL', [scope.workspaceId, scope.projectId, c]);
  if (!j) fail(400, `Job ID "${c.slice(0, 40)}" is not a job of this project`);
  return Number(j.id);
}
// One step through the Bank Review code, as the person who turned the feed on.
async function applyStep(scope, perms, lineId, step, sheet) {
  if (!perms.books_edit || !perms.money_view) fail(403, 'The person who turned on the Bank Feed no longer has books.edit and money.view');
  const id = Number(lineId);
  if (step.op === 'undo') return review.undoLine(scope, { line_id: id }, { mayOverride: false });
  if (step.op === 'exclude') return review.excludeLine(scope, { line_id: id, reason: sheet.note });
  if (step.op === 'note') return review.noteLine(scope, { line_id: id, note: sheet.note });
  if (step.op === 'add') {
    if (!sheet.category) fail(400, 'Added needs a Category');
    return review.addLine(scope, { line_id: id, account_id: await accountOf(scope, sheet.category), job_id: await jobOf(scope, sheet.job), memo: sheet.note }, { mayOverride: false });
  }
  if (step.op === 'match') {
    if (!sheet.match) fail(400, 'Matched needs a Match key (from Bank Review, e.g. ledger:812 or bill:44)');
    return review.matchLine(scope, { line_id: id, candidate: sheet.match }, { mayOverride: false });
  }
  fail(400, 'Nothing to apply');
}

// ---------------------------------------------------------------- settings
export async function enableFeed(scope, input) {
  const bank = await bankAccountOf({ all: q, get: one }, scope, input.bank_account_id);
  let sheetId = input.sheet_url ? parseSheetUrl(input.sheet_url) : '';
  if (!sheetId) sheetId = (await one('SELECT spreadsheet_id FROM field_sync_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]))?.spreadsheet_id || '';
  if (!sheetId) fail(400, 'Paste the Google Sheet link (this project has no Roofing Books sheet set up)');
  const title = norm(input.title || defaultTitle(bank)).slice(0, 100);
  if (!title || /[[\]*?:/\\]/.test(title)) fail(400, 'A tab title cannot be blank or contain [ ] * ? : / \\');
  await q(`INSERT INTO books_bank_sheets (workspace_id, project_id, bank_account_id, spreadsheet_id, tab_title, enabled, enabled_by, last_version, app_sig, next_try_at, backoff_s, last_error)
    VALUES (?,?,?,?,?,1,?,'','',NULL,0,'') ON DUPLICATE KEY UPDATE spreadsheet_id=VALUES(spreadsheet_id), tab_title=VALUES(tab_title), enabled=1,
    enabled_by=VALUES(enabled_by), last_version='', app_sig='', next_try_at=NULL, backoff_s=0, last_error=''`,
  [scope.workspaceId, scope.projectId, bank.id, sheetId, title, scope.userId ?? null]);
  const st = await settingsOf(scope, bank.id);
  // Another sheet or tab: the old bases describe other rows.
  await q('DELETE FROM books_bank_sheet_rows WHERE sheet_id=? AND project_id=?', [st.id, scope.projectId]);
  await activity({ run: (sql, p) => q(sql, p) }, scope, 'books.bank.sheet.enabled', Number(bank.id), `${bank.name}: Bank Feed tab "${title}" turned on`);
  return { bank_account_id: Number(bank.id), spreadsheet_id: sheetId, tab_title: title, enabled: true };
}
export async function disableFeed(scope, input) {
  const r = await q('UPDATE books_bank_sheets SET enabled=0 WHERE workspace_id=? AND project_id=? AND bank_account_id=?', [scope.workspaceId, scope.projectId, Number(input.bank_account_id)]);
  if (!r.affectedRows) fail(404, 'The Bank Feed is not set up for this bank account');
  return { bank_account_id: Number(input.bank_account_id), enabled: false };
}
export async function feedStatus(scope) {
  const rows = await q('SELECT bank_account_id, spreadsheet_id, tab_title, enabled, last_sync_at, next_try_at, backoff_s, last_error, last_result FROM books_bank_sheets WHERE workspace_id=? AND project_id=? ORDER BY bank_account_id', [scope.workspaceId, scope.projectId]).catch(() => []);
  return rows.map((r) => {
    let last = null; try { last = r.last_result ? JSON.parse(r.last_result) : null; } catch { last = null; }
    return { bank_account_id: Number(r.bank_account_id), enabled: !!Number(r.enabled), tab_title: r.tab_title, url: `https://docs.google.com/spreadsheets/d/${r.spreadsheet_id}/edit`, last_sync_at: r.last_sync_at, next_try_at: r.next_try_at, backoff_s: Number(r.backoff_s) || 0, last_error: r.last_error, last };
  });
}

// ---------------------------------------------------------------- one pass
// Creates the tab when missing, reads it, merges every row, writes what changed, appends missing lines. force: read even
// when neither the sheet (Drive version) nor RankHub (line signature) changed.
export async function syncFeed(scope, bankId, { force = false, log = () => {} } = {}) {
  const st = await settingsOf(scope, bankId);
  if (!st || !Number(st.enabled) || disabledGlobally()) return { skipped: 'disabled' };
  const now = cfg.now();
  if (!force && st.next_try_at && new Date(st.next_try_at) > now) return { skipped: 'backoff' };
  const client = clientFor(scope.workspaceId);
  const actor = { workspaceId: scope.workspaceId, projectId: scope.projectId, userId: st.enabled_by == null ? null : Number(st.enabled_by) };
  try {
    const bank = await bankAccountOf({ all: q, get: one }, scope, bankId);
    const sig = await appSig(scope, bank.id);
    const ver = await client.version(st.spreadsheet_id);
    const due = force || ver.version !== st.last_version || sig !== st.app_sig || !st.last_full_at || now - new Date(st.last_full_at) >= FULL_EVERY_MS;
    if (!due) return { skipped: 'unchanged' };
    const out = await passOf(client, st, actor, bank, log);
    await q('UPDATE books_bank_sheets SET last_version=?, app_sig=?, last_full_at=?, last_sync_at=?, backoff_s=0, next_try_at=NULL, last_error=?, last_result=? WHERE id=?',
      [(await client.version(st.spreadsheet_id)).version, await appSig(scope, bank.id), now, now, '', JSON.stringify(out).slice(0, 1000), st.id]);
    log('info', `bank feed p${scope.projectId} b${bank.id}: ${out.appended} appended, ${out.updated} updated, ${out.applied} applied, ${out.refused} refused, ${out.restored} restored, ${out.conflicts} conflicts`);
    return out;
  } catch (e) {
    if (!e.sheets && !e.crm) throw e;
    const backoff = nextBackoff(Number(st.backoff_s) || 0, e.retryAfterS);
    await q('UPDATE books_bank_sheets SET backoff_s=?, next_try_at=?, last_error=? WHERE id=?', [backoff, new Date(now.getTime() + backoff * 1000), String(e.message).slice(0, 500), st.id]);
    log('warn', `bank feed p${scope.projectId} b${bankId} backing off ${backoff}s: ${e.status || ''}`);
    return { error: e.message, backoff_s: backoff };
  }
}

async function ensureTab(client, st, rowsNeeded) {
  let props = (await client.sheetProps(st.spreadsheet_id)).find((t) => t.title === st.tab_title);
  let created = false;
  if (!props) {
    const rowCount = Math.max(1000, rowsNeeded + 200);
    const res = await client.structure(st.spreadsheet_id, [{ addSheet: { properties: { title: st.tab_title, gridProperties: { rowCount, columnCount: WIDTH, frozenRowCount: 1 } } } }]);
    const sheetId = Number(res.replies?.[0]?.addSheet?.properties?.sheetId ?? 0);
    const col = (k) => COLUMNS.findIndex((c) => c[0] === k);
    await client.structure(st.spreadsheet_id, [
      { setDataValidation: { range: { sheetId, startRowIndex: 1, startColumnIndex: col('status'), endColumnIndex: col('status') + 1 }, rule: { condition: { type: 'ONE_OF_LIST', values: STATUSES.map((v) => ({ userEnteredValue: v })) }, strict: false, showCustomUi: true } } },
      { addProtectedRange: { protectedRange: { range: { sheetId, startColumnIndex: 0, endColumnIndex: col('suggested') + 1 }, description: 'RankHub Bank Feed: statement columns are written by RankHub; edits here are put back.', warningOnly: true } } },
    ]);
    await client.batchUpdate(st.spreadsheet_id, [{ range: `${quoteTab(st.tab_title)}!A1:${colLetter(WIDTH - 1)}1`, values: [HEADERS] }]);
    props = { title: st.tab_title, sheetId, rowCount, columnCount: WIDTH };
    created = true;
  }
  return { props, created };
}

async function passOf(client, st, actor, bank, log) {
  const scope = { workspaceId: actor.workspaceId, projectId: actor.projectId, userId: actor.userId };
  const lines = await appLines(scope, bank);
  const { props, created } = await ensureTab(client, st, lines.length + 1);
  const raw = (await client.batchGet(st.spreadsheet_id, [st.tab_title]))[st.tab_title] || [];
  let feed = parseFeed(raw);
  const out = { created, lines: lines.length, rows: 0, appended: 0, updated: 0, applied: 0, refused: 0, restored: 0, conflicts: 0, drafts: 0, adopted: 0, gone: 0, duplicates: 0 };
  const data = [];
  if (feed.header < 0) {
    if (raw.some((r) => (r || []).some((c) => String(c).trim()))) fail(409, `The Bank Feed tab "${st.tab_title}" has no RankHub header row. Put the header back (row 1) or delete the tab to let RankHub recreate it.`);
    data.push({ range: `${quoteTab(st.tab_title)}!A1:${colLetter(WIDTH - 1)}1`, values: [HEADERS] });
    feed = { header: 0, cols: Object.fromEntries(COLUMNS.map(([k], i) => [k, i])), records: [] };
  }
  const missingCols = COLUMNS.filter(([k]) => feed.cols[k] === undefined).map(([, h]) => h);
  if (missingCols.length) fail(409, `The Bank Feed tab is missing the column(s) ${missingCols.join(', ')}. Put the header back (row 1) or delete the tab to let RankHub recreate it.`);
  // Cells go where the header says (the owner may have moved columns).
  const width = Math.max(...Object.values(feed.cols)) + 1;
  const arrOf = (r) => { const a = new Array(width).fill(null); for (const [k] of COLUMNS) a[feed.cols[k]] = cellOf(k, r[k] ?? ''); return a; };
  const rowRange = (from, to) => `${quoteTab(st.tab_title)}!A${from}:${colLetter(width - 1)}${to}`;
  const perms = await team.permFlags(scope);
  const bases = await basesOf(st.id);
  const byId = new Map(lines.map((l) => [String(l.id), l]));
  const seen = new Set();
  const newBases = [];
  const note = async (action, id, detail) => activity({ run: (sql, p) => q(sql, p) }, scope, action, Number(id), `${bank.name} line #${id}: ${detail}`.slice(0, 500));
  out.rows = feed.records.length;
  for (const rec of feed.records) {
    if (seen.has(rec.id)) { out.duplicates += 1; continue; }
    seen.add(rec.id);
    const line = byId.get(rec.id);
    if (!line) { // gone from RankHub (its import was deleted): marked once, the row is never deleted
      if (rec.cells.status !== 'deleted in rankhub') { data.push({ range: rowRange(rec.row, rec.row), values: [arrOf({ ...rec.cells, status: 'deleted in RankHub' })] }); out.gone += 1; }
      continue;
    }
    const base = bases.get(rec.id) || null;
    let app = appRow(line, base);
    const sheetEd = pickKeys(rec.cells, EDITABLE);
    let write = false;
    if (!same(pickKeys(rec.cells, READONLY), pickKeys(app, READONLY), READONLY)) {
      write = true; out.restored += 1;
      await note('books.bank.sheet.restored', rec.id, 'a statement cell was edited in the sheet and RankHub put it back (Line ID, Date, Money In, Money Out, Payee, Bank Memo and Suggested are read-only there)');
    }
    if (!base) { // no agreed values yet (a re-enabled feed): RankHub's view is adopted, nothing in the sheet is applied
      if (!same(sheetEd, pickKeys(app, EDITABLE), EDITABLE)) { write = true; out.adopted += 1; }
    } else {
      const baseEd = pickKeys(base, EDITABLE);
      const sheetChanged = !same(sheetEd, baseEd, EDITABLE);
      const appChanged = !same(pickKeys(app, EDITABLE), baseEd, EDITABLE);
      if (sheetChanged && appChanged) {
        write = true; out.conflicts += 1;
        await note('books.bank.sheet.conflict', rec.id, `changed in both places; RankHub kept its values (the sheet had Status "${sheetEd.status}", Category "${sheetEd.category}")`);
      } else if (sheetChanged) {
        const plan = planEdit(line.status, sheetEd, baseEd);
        if (plan.error) {
          write = true; out.refused += 1;
          await note('books.bank.sheet.refused', rec.id, plan.error);
        } else if (!plan.length) {
          out.drafts += 1; app = { ...app, ...pickKeys(sheetEd, ['job', 'match']) }; // a draft on a NEW line stays in the sheet
        } else {
          try {
            for (const step of plan) await applyStep(scope, perms, rec.id, step, sheetEd);
            out.applied += 1;
            await note('books.bank.sheet.applied', rec.id, `sheet edit applied: ${plan.map((x) => x.op).join(' then ')}${sheetEd.category ? ` (${sheetEd.category})` : ''}`);
          } catch (e) {
            if (!e.crm) throw e;
            out.refused += 1;
            await note('books.bank.sheet.refused', rec.id, `sheet edit not applied: ${e.message}`);
          }
          app = appRow((await appLines(scope, bank, line.id))[0] || line, null);
        }
      }
    }
    if (!write && !same(sheetEd, pickKeys(app, EDITABLE), EDITABLE)) write = true;
    if (write) { data.push({ range: rowRange(rec.row, rec.row), values: [arrOf(app)] }); out.updated += 1; }
    newBases.push([rec.id, pickKeys(app, EDITABLE)]);
  }
  // Lines with no row yet: appended below the last used row, in date order.
  const missing = lines.filter((l) => !seen.has(String(l.id)));
  const from = Math.max(raw.length, feed.header + 1) + 1;
  if (missing.length) {
    const values = missing.map((l) => { const r = appRow(l, null); newBases.push([String(l.id), pickKeys(r, EDITABLE)]); return arrOf(r).map((v) => v ?? ''); });
    const to = from + missing.length - 1;
    if (to > props.rowCount) await client.structure(st.spreadsheet_id, [{ appendDimension: { sheetId: props.sheetId, dimension: 'ROWS', length: to - props.rowCount + 200 } }]);
    data.push({ range: rowRange(from, to), values });
    out.appended = missing.length;
  }
  if (data.length) await client.batchUpdate(st.spreadsheet_id, data);
  await saveBases(st, newBases);
  if (data.length) log('info', `bank feed b${bank.id}: wrote ${data.length} range(s)`);
  return out;
}

// ---------------------------------------------------------------- scheduling
export const enqueueFeed = (scope, bankId) => enqueue(BANK_SHEET_JOB, { key: `bank-sheet:${scope.projectId}:${bankId}`, projectId: scope.projectId, bankAccountId: Number(bankId) }, { workspaceId: scope.workspaceId, dedupe: true });
export async function ensureBankSheetJobs() {
  if (disabledGlobally()) return 0;
  const rows = await q('SELECT workspace_id, project_id, bank_account_id FROM books_bank_sheets WHERE enabled=1 AND (next_try_at IS NULL OR next_try_at <= NOW(3))').catch(() => []);
  for (const r of rows) await enqueueFeed({ workspaceId: r.workspace_id, projectId: r.project_id }, r.bank_account_id).catch(() => null);
  return rows.length;
}
export async function runFeed(scope, bankId, opts = {}) {
  if (!Number(bankId)) fail(400, 'Pick a bank account');
  const r = await withAdvisoryLock(`bank-sheet:${scope.projectId}:${Number(bankId)}`, () => syncFeed(scope, bankId, opts), { waitSeconds: opts.wait ? 30 : 0 });
  return r.acquired ? r.value : { skipped: 'busy' };
}
registerJob(BANK_SHEET_JOB, async (job, { log = () => {} } = {}) => {
  const scope = { workspaceId: job.workspace_id, projectId: Number(job.payload.projectId), userId: null };
  return { done: true, result: await runFeed(scope, Number(job.payload.bankAccountId), { log }) };
});
// The button / MCP call: one forced pass now; a Google failure or a busy feed is an error for the caller.
export async function syncNow(scope, bankId) {
  const r = await runFeed(scope, bankId, { force: true, wait: true });
  if (r.skipped === 'disabled') fail(409, 'The Bank Feed is off for this bank account. Turn it on first.');
  if (r.skipped === 'busy') fail(409, 'A Bank Feed pass is running; try again in a minute.');
  if (r.error) fail(502, `Google Sheets: ${r.error}`);
  return r;
}
// Exported for tests.
export const _internal = { appLines, accountOf, jobOf };
