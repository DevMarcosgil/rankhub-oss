// src/books/bank-parse.js — Books PR 4: turns an UNTRUSTED statement (pasted or chosen CSV / OFX text) into plain rows.
// Pure functions, no database. The rules that matter for money:
//   * Amounts go from text straight to integer cents (BigInt): no parseFloat, no Number(), no rounding. Accepted:
//     1234.5, 1,234.50, $12.00, -12.00, +12.00, 12.00-, (12.00). Refused with a reason: a third decimal that is not 0
//     (12.005), a comma as the decimal mark (12,50), a doubled sign ((-12.00)), letters, over $1 billion.
//   * Signs follow the ledger: money in is positive on a bank account. mapping.flip flips a file whose sign is the
//     bank's (a credit card lists charges as positive; in the ledger a charge is a credit to the card, so negative).
//   * Text is capped (MAX_TEXT_BYTES, MAX_ROWS), control and bidi characters are dropped, nothing is evaluated or fetched.
//   * A cell that starts with = + - @ is stored as typed; src/util/csv.js formulaSafe neutralises it on every export and
//     EJS escapes it on every page.
//   * The file is never stored. fileHash() is the sha256 of the normalised text for the "same file twice" check.
import { createHash } from 'node:crypto';
import { parseCsv } from '../util/csv.js';

export class BankParseError extends Error {
  constructor(message) { super(message); this.name = 'BankParseError'; this.statusCode = 400; this.crm = true; }
}
export const MAX_TEXT_BYTES = 700000; // the app's body limit is 2 MiB (src/app.js:53) and a form post is percent-encoded
export const MAX_ROWS = 5000;
const MAX_CENTS = 100000000000n; // $1 billion, the ledger's cap (src/books/ledger.js MAX)
const sha = (s) => createHash('sha256').update(s).digest('hex');

export function parseAmountCents(raw) {
  let s = String(raw ?? '').replace(/[\s\u00a0]/g, '').replace(/\$/g, '');
  if (s === '') throw new BankParseError('Amount is blank');
  let neg = 0;
  if (/^\(.*\)$/.test(s)) { neg += 1; s = s.slice(1, -1); }
  if (s.startsWith('-')) { neg += 1; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
  if (s.endsWith('-')) { neg += 1; s = s.slice(0, -1); }
  if (neg > 1) throw new BankParseError(`Amount "${String(raw).trim().slice(0, 40)}" has two negative signs`);
  const m = /^(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d+))?$/.exec(s);
  if (!m || (m[1] == null && m[2] == null)) throw new BankParseError(`Amount "${String(raw).trim().slice(0, 40)}" is not a dollar amount like 1,234.50`);
  const whole = (m[1] || '0').replace(/,/g, '');
  const frac = m[2] || '';
  if (frac.length > 2 && /[1-9]/.test(frac.slice(2))) throw new BankParseError(`Amount "${String(raw).trim().slice(0, 40)}" has more than two decimal places`);
  const c = BigInt(whole) * 100n + BigInt((frac + '00').slice(0, 2));
  if (c > MAX_CENTS) throw new BankParseError('Amount is too large');
  return neg ? -c : c;
}

const pad = (n) => String(n).padStart(2, '0');
function validDate(y, m, d) {
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}
// fmt: auto (a four-digit year first = ymd, else mdy), mdy, dmy or ymd. Also 20260305, 20260305120000.000[-5:EST], 2026-03-05T10:00:00.
export function parseDateStr(raw, fmt = 'auto') {
  const s = String(raw ?? '').trim();
  if (!s) throw new BankParseError('Date is blank');
  let m = /^(\d{4})(\d{2})(\d{2})(?:\d{0,6}(?:\.\d+)?)?(?:\[[^\]]*\])?$/.exec(s);
  let y; let mo; let d;
  if (m) { [y, mo, d] = [m[1], m[2], m[3]].map(Number); } else {
    m = /^(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,4})(?:[T\s].*)?$/.exec(s);
    if (!m) throw new BankParseError(`Date "${s.slice(0, 30)}" is not a date like 2026-03-31 or 03/31/2026`);
    const [a, b, c] = [m[1], m[2], m[3]];
    const year = (v) => (v.length <= 2 ? 2000 + Number(v) : Number(v));
    const f = fmt === 'auto' ? (a.length === 4 ? 'ymd' : 'mdy') : fmt;
    if (f === 'ymd') { if (a.length !== 4) throw new BankParseError(`Date "${s.slice(0, 30)}" does not start with a four-digit year`); [y, mo, d] = [Number(a), Number(b), Number(c)]; }
    else if (f === 'mdy') [y, mo, d] = [year(c), Number(a), Number(b)];
    else if (f === 'dmy') [y, mo, d] = [year(c), Number(b), Number(a)];
    else throw new BankParseError('Date format is auto, mdy, dmy or ymd');
  }
  const out = validDate(y, mo, d);
  if (!out) throw new BankParseError(`Date "${s.slice(0, 30)}" is not a real date`);
  return out;
}

// Free text from a bank: control, zero-width and bidi characters become spaces, whitespace collapses, length is capped.
export function cleanText(v, max = 255) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
export function normalizeText(text) {
  if (typeof text !== 'string') throw new BankParseError('Paste or choose the statement text');
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw new BankParseError(`The statement is larger than ${Math.round(MAX_TEXT_BYTES / 1000)} KB. Split it by month and import each part.`);
  if (text.includes('\u0000')) throw new BankParseError('This is not a text statement (it contains binary data). Export CSV or OFX from your bank.');
  return text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
}
export const fileHash = (text) => sha(normalizeText(text));

export function detectFormat(text) {
  const head = normalizeText(text).slice(0, 4000);
  if (/<OFX[\s>]/i.test(head) || /^\s*OFXHEADER:/i.test(head)) return 'ofx';
  return 'csv';
}

// ---- CSV ----
export const MAPPING_FIELDS = ['date', 'payee', 'memo', 'amount', 'debit', 'credit', 'fitid'];
const GUESS = {
  date: /^(posted?\s*date|transaction\s*date|trans\.?\s*date|date)$/i,
  payee: /^(description|payee|name|merchant|details?|transaction\s*description)$/i,
  memo: /^(memo|notes?|reference|extended\s*description|category)$/i,
  amount: /^(amount|transaction\s*amount)$/i,
  debit: /^(debit|withdrawals?|money\s*out|paid\s*out|charges?)$/i,
  credit: /^(credit|deposits?|money\s*in|paid\s*in|payments?)$/i,
  fitid: /^(fitid|transaction\s*id|reference\s*number|ref(erence)?\s*#?|id)$/i,
};
export function guessMapping(header) {
  const map = {};
  header.forEach((h, i) => { const name = String(h || '').trim(); for (const [k, re] of Object.entries(GUESS)) if (map[k] == null && re.test(name)) map[k] = i; });
  if (map.amount != null) { delete map.debit; delete map.credit; }
  return map;
}
const colIndex = (v, width, label) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n >= width) throw new BankParseError(`${label}: pick one of the columns in the file`);
  return n;
};
// text -> { format, header, mapping, rows, errors, skipped, ledger_balance }. mapping: { has_header, date, payee, memo,
// amount, debit, credit, fitid, date_format, flip } (column numbers from 0). mappingIn._explicit: use only the given columns.
export function parseCsvStatement(text, mappingIn = {}) {
  const norm = normalizeText(text);
  let grid;
  try { grid = parseCsv(norm, { maxBytes: MAX_TEXT_BYTES }); } catch (e) { throw new BankParseError(e.message); }
  if (!grid.length) throw new BankParseError('The statement has no rows');
  const hasHeader = !['0', 'false', 'off', 'no'].includes(String(mappingIn.has_header ?? '1').toLowerCase());
  const header = hasHeader ? grid[0] : grid[0].map((_, i) => `Column ${i + 1}`);
  const body = hasHeader ? grid.slice(1) : grid;
  const width = Math.max(header.length, ...body.slice(0, 50).map((r) => r.length));
  const guessed = hasHeader ? guessMapping(header) : {};
  const pick = (k) => (mappingIn[k] !== undefined && mappingIn[k] !== '' ? mappingIn[k] : (mappingIn._explicit ? null : guessed[k]));
  const mapping = { has_header: hasHeader ? 1 : 0, date_format: ['auto', 'mdy', 'dmy', 'ymd'].includes(mappingIn.date_format) ? mappingIn.date_format : 'auto', flip: ['1', 'true', 'on', 'yes'].includes(String(mappingIn.flip ?? '').toLowerCase()) ? 1 : 0 };
  for (const k of MAPPING_FIELDS) mapping[k] = colIndex(pick(k), width, k);
  if (mapping.date == null) throw new BankParseError('Pick the Date column');
  if (mapping.amount == null && mapping.debit == null && mapping.credit == null) throw new BankParseError('Pick the Amount column, or the Money out and Money in columns');
  if (mapping.amount != null && (mapping.debit != null || mapping.credit != null)) throw new BankParseError('Use either one Amount column or separate Money out / Money in columns, not both');
  if (body.length > MAX_ROWS) throw new BankParseError(`More than ${MAX_ROWS} rows. Split the statement by month.`);
  const rows = []; const errors = []; let skipped = 0;
  body.forEach((r, i) => {
    const line_no = i + 1 + (hasHeader ? 1 : 0);
    const cell = (k) => (mapping[k] == null ? '' : String(r[mapping[k]] ?? ''));
    try {
      const posted_on = parseDateStr(cell('date'), mapping.date_format);
      let cents;
      if (mapping.amount != null) cents = parseAmountCents(cell('amount'));
      else {
        const out = cell('debit').trim() === '' ? 0n : parseAmountCents(cell('debit'));
        const inn = cell('credit').trim() === '' ? 0n : parseAmountCents(cell('credit'));
        if (out < 0n || inn < 0n) throw new BankParseError('Money out and Money in columns must hold positive amounts');
        if (out !== 0n && inn !== 0n) throw new BankParseError('A row has both Money out and Money in');
        cents = inn - out;
      }
      if (mapping.flip) cents = -cents;
      if (cents === 0n) { skipped += 1; return; }
      rows.push({ line_no, posted_on, amount_cents: cents, payee: cleanText(cell('payee')), memo: cleanText(cell('memo')), fitid: cleanText(cell('fitid'), 80) });
    } catch (e) {
      if (!(e instanceof BankParseError)) throw e;
      errors.push({ line_no, message: e.message, raw: cleanText(r.join(' | '), 120) });
    }
  });
  return { format: 'csv', header: header.map((h) => cleanText(h, 60)), mapping, rows, errors, skipped, ledger_balance: null };
}

// ---- OFX (v1 SGML and v2 XML): a regex over the <STMTTRN> aggregates. No XML parser, so no entity expansion, no fetch. ----
const unent = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const leaf = (block, tag) => { const m = new RegExp(`<${tag}>([^<\\r\\n]*)`, 'i').exec(block); return m ? unent(m[1].trim()) : ''; };
export function parseOfxStatement(text) {
  const norm = normalizeText(text);
  if (!/<OFX[\s>]/i.test(norm)) throw new BankParseError('This is not an OFX file (no <OFX> element)');
  if (/<!(DOCTYPE|ENTITY)/i.test(norm)) throw new BankParseError('This OFX file carries a DOCTYPE or ENTITY, which is not accepted');
  const cur = leaf(norm, 'CURDEF');
  if (cur && cur.toUpperCase() !== 'USD') throw new BankParseError(`This statement is in ${cur.slice(0, 5)}. Books handles US dollars only.`);
  const blocks = norm.match(/<STMTTRN>[\s\S]*?<\/STMTTRN>/gi) || [];
  if (!blocks.length) throw new BankParseError('No transactions (<STMTTRN>) found in this OFX file');
  if (blocks.length > MAX_ROWS) throw new BankParseError(`More than ${MAX_ROWS} transactions. Split the statement by month.`);
  const rows = []; const errors = []; let skipped = 0;
  blocks.forEach((b, i) => {
    const line_no = i + 1;
    try {
      const posted_on = parseDateStr(leaf(b, 'DTPOSTED').slice(0, 8), 'ymd');
      const cents = parseAmountCents(leaf(b, 'TRNAMT'));
      if (cents === 0n) { skipped += 1; return; }
      const name = leaf(b, 'NAME') || leaf(b, 'PAYEE');
      rows.push({ line_no, posted_on, amount_cents: cents, payee: cleanText(name), memo: cleanText([leaf(b, 'MEMO'), leaf(b, 'CHECKNUM') ? `Check ${leaf(b, 'CHECKNUM')}` : ''].filter(Boolean).join(' ')), fitid: cleanText(leaf(b, 'FITID'), 80) });
    } catch (e) {
      if (!(e instanceof BankParseError)) throw e;
      errors.push({ line_no, message: e.message, raw: cleanText(b.replace(/\s+/g, ' '), 120) });
    }
  });
  let ledger_balance = null;
  const lb = /<LEDGERBAL>[\s\S]*?<\/LEDGERBAL>/i.exec(norm);
  if (lb) { try { ledger_balance = { cents: parseAmountCents(leaf(lb[0], 'BALAMT')), as_of: parseDateStr(leaf(lb[0], 'DTASOF').slice(0, 8), 'ymd') }; } catch { ledger_balance = null; } }
  return { format: 'ofx', header: [], mapping: null, rows, errors, skipped, ledger_balance };
}

export function parseStatement(text, { format = 'auto', mapping = {} } = {}) {
  const f = format === 'auto' || !format ? detectFormat(text) : format;
  if (f === 'ofx') return parseOfxStatement(text);
  if (f === 'csv') return parseCsvStatement(text, mapping);
  throw new BankParseError('Format is csv or ofx');
}

// Adds dedupe_key to each row.
//   OFX (strict): a FITID is the bank's unique id for the line (OFX requires it), so the key is account + FITID and a FITID
//   repeated inside one file is the same line.
//   CSV: a column named Reference or ID is often a type or batch code (POS, ACH, a card number), not a unique id, so the
//   FITID only joins the key: account + FITID + date + cents + the nth identical line in this file. Two POS lines with
//   different amounts or dates are two lines; the same line imported again still produces the same key.
//   Without a FITID: account + date + cents + payee (lower-case) + the nth identical line in this file, so two real
//   $5.00 coffees on one day both import and the same file imported again produces the same keys (zero new rows).
export function addDedupeKeys(bankAccountId, rows, { format = 'ofx' } = {}) {
  const seen = new Map();
  const nth = (base) => { const n = (seen.get(base) || 0) + 1; seen.set(base, n); return sha(`${base}|${n}`); };
  for (const r of rows) {
    if (r.fitid && format !== 'csv') { r.dedupe_key = sha(`${bankAccountId}|fitid|${r.fitid}`); continue; }
    if (r.fitid) { r.dedupe_key = nth(`${bankAccountId}|csvref|${r.fitid}|${r.posted_on}|${r.amount_cents}`); continue; }
    r.dedupe_key = nth(`${bankAccountId}|${r.posted_on}|${r.amount_cents}|${r.payee.toLowerCase()}`);
  }
  return rows;
}
