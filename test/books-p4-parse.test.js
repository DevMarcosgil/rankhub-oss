// test/books-p4-parse.test.js — Books PR 4 Task 1: the statement parsers. Pure functions, no database.
// Money goes from text to integer cents with no floating point; the file is untrusted text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAmountCents, parseDateStr, cleanText, parseCsvStatement, parseOfxStatement, parseStatement, detectFormat, addDedupeKeys, fileHash, normalizeText, BankParseError, MAX_TEXT_BYTES, MAX_ROWS } from '../src/books/bank-parse.js';
import { formulaSafe } from '../src/util/csv.js';

test('amounts: thousands, parentheses, trailing minus and a dollar sign all land on exact cents', () => {
  const ok = [['0.1', 10n], ['0.2', 20n], ['0.30', 30n], ['1,234.50', 123450n], ['$1,234.50', 123450n], ['-12.00', -1200n], ['+12.00', 1200n], ['(12.00)', -1200n], ['12.00-', -1200n], ['-$5', -500n], ['.5', 50n], ['12.500', 1250n], ['12.0', 1200n], ['1000000.00', 100000000n], ['0.00', 0n], ['99999999.99', 9999999999n]];
  for (const [raw, want] of ok) assert.equal(parseAmountCents(raw), want, raw);
  assert.equal(parseAmountCents('0.1') + parseAmountCents('0.2'), parseAmountCents('0.3'), 'cents add exactly where floats do not');
  assert.equal(typeof parseAmountCents('1.00'), 'bigint');
});

test('amounts: ambiguous or lossy text is refused, never rounded', () => {
  for (const raw of ['12.005', '12.001', '0.999', '12,50', '1,23,456.00', '1234,567.00', '(-12.00)', '--5', '12.00-5', 'abc', '12abc', '', '   ', '.', '$', '1e3', '1.2.3', '1000000000.01', '(12.00']) {
    assert.throws(() => parseAmountCents(raw), BankParseError, JSON.stringify(raw));
  }
});

test('dates: ISO, US, compact and OFX forms; real calendar days only', () => {
  assert.equal(parseDateStr('2026-03-05'), '2026-03-05');
  assert.equal(parseDateStr('03/05/2026'), '2026-03-05');
  assert.equal(parseDateStr('3/5/26'), '2026-03-05');
  assert.equal(parseDateStr('05/03/2026', 'dmy'), '2026-03-05');
  assert.equal(parseDateStr('20260305'), '2026-03-05');
  assert.equal(parseDateStr('20260305120000.000[-5:EST]'), '2026-03-05');
  assert.equal(parseDateStr('2026-03-05T10:00:00'), '2026-03-05');
  assert.equal(parseDateStr('2028-02-29'), '2028-02-29');
  for (const bad of ['2026-02-30', '2027-02-29', '13/01/2026', '2026-13-01', '', 'yesterday', '1999-12-31', '2101-01-01']) assert.throws(() => parseDateStr(bad), BankParseError, bad);
});

test('cleanText drops control and bidi characters and keeps a leading formula character as typed', () => {
  assert.equal(cleanText('  ACME \u0000\u0007 CO\t\n  PAYMENT  '), 'ACME CO PAYMENT');
  assert.equal(cleanText('=HYPERLINK("http://x","y")'), '=HYPERLINK("http://x","y")');
  assert.equal(cleanText('a\u202eb'), 'a b');
  assert.equal(cleanText('x'.repeat(400)).length, 255);
  for (const s of ['=1+1', '+SUM(A1)', '-2+3', '@cmd', '  =x']) assert.ok(formulaSafe(s).startsWith("'"), s);
  assert.equal(formulaSafe('-12.50'), '-12.50', 'a plain number stays numeric on export');
});

const CSV = 'Date,Description,Amount,Reference\n03/01/2026,"ACME ROOFING SUPPLY, INC",-1234.50,A1\n03/02/2026,CUSTOMER DEPOSIT,2500.00,A2\n03/03/2026,ZERO LINE,0.00,A3\n03/04/2026,BAD,12.005,A4\n13/45/2026,BAD DATE,5.00,A5\n';

test('csv: header guess, signed amounts, zero lines skipped, bad rows reported with their line numbers', () => {
  const p = parseCsvStatement(CSV);
  assert.deepEqual([p.mapping.date, p.mapping.payee, p.mapping.amount, p.mapping.fitid], [0, 1, 2, 3]);
  assert.equal(p.rows.length, 2);
  assert.deepEqual(p.rows.map((r) => [r.posted_on, r.amount_cents, r.payee, r.fitid]), [['2026-03-01', -123450n, 'ACME ROOFING SUPPLY, INC', 'A1'], ['2026-03-02', 250000n, 'CUSTOMER DEPOSIT', 'A2']]);
  assert.equal(p.skipped, 1);
  assert.deepEqual(p.errors.map((e) => e.line_no), [5, 6]);
  assert.match(p.errors[0].message, /more than two decimal places/);
});

test('csv: Money out / Money in columns, flip for cards, explicit mapping beats the guess, both-sides row refused', () => {
  const t = 'Posted,Memo,Withdrawal,Deposit\n2026-03-01,Fuel,45.10,\n2026-03-02,Check 101,,300.00\n2026-03-03,Weird,5.00,5.00\n';
  const p = parseCsvStatement(t, { _explicit: true, date: 0, payee: 1, debit: 2, credit: 3 });
  assert.deepEqual(p.rows.map((r) => r.amount_cents), [-4510n, 30000n]);
  assert.match(p.errors[0].message, /both Money out and Money in/);
  const card = parseCsvStatement('Date,Desc,Amount\n2026-03-01,Lowes,45.10\n2026-03-02,Payment,-300.00\n', { flip: '1' });
  assert.deepEqual(card.rows.map((r) => r.amount_cents), [-4510n, 30000n], 'a card statement lists charges as positive; flipped, a charge is money out');
  assert.throws(() => parseCsvStatement('Date,Desc\n2026-03-01,x\n'), /Amount column/);
  assert.throws(() => parseCsvStatement('Date,Amount\n2026-03-01,5\n', { _explicit: true, date: 0, amount: 1, debit: 1 }), /not both/);
  assert.throws(() => parseCsvStatement('Date,Amount\n2026-03-01,5\n', { _explicit: true, date: 0, amount: 9 }), /pick one of the columns/);
  assert.equal(parseCsvStatement('2026-03-01,Fuel,-45.10\n', { has_header: '0', _explicit: true, date: 0, payee: 1, amount: 2 }).rows.length, 1);
});

test('csv: caps on size and rows, binary text, malformed quoting', () => {
  assert.throws(() => normalizeText('x'.repeat(MAX_TEXT_BYTES + 1)), /larger than/);
  assert.throws(() => normalizeText('a\u0000b'), /binary/);
  const many = `Date,Amount\n${Array.from({ length: MAX_ROWS + 1 }, () => '2026-03-01,1.00').join('\n')}\n`;
  assert.ok(Buffer.byteLength(many) <= MAX_TEXT_BYTES, 'the row cap is reachable under the byte cap');
  assert.throws(() => parseCsvStatement(many), /More than/);
  assert.throws(() => parseCsvStatement('Date,Amount\n"2026-03-01,5\n'), /unclosed/);
  assert.throws(() => normalizeText(123), BankParseError);
});

const OFX_V1 = `OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n\n<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>20260310<LANGUAGE>ENG</SONRS></SIGNONMSGSRSV1>
<BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>123<ACCTID>9876<ACCTTYPE>CHECKING</BANKACCTFROM>
<BANKTRANLIST><DTSTART>20260301<DTEND>20260310
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260302120000.000[-5:EST]<TRNAMT>-45.10<FITID>F1<NAME>LOWES &amp; CO<MEMO>Store 12</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260303<TRNAMT>1,000.00<FITID>F2<NAME>DEPOSIT</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260304<TRNAMT>-1.005<FITID>F3<NAME>BAD</STMTTRN>
</BANKTRANLIST><LEDGERBAL><BALAMT>5000.25<DTASOF>20260310</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

test('ofx: SGML statement parses to cents, entities decoded, bad row reported, ledger balance read', () => {
  assert.equal(detectFormat(OFX_V1), 'ofx');
  const p = parseOfxStatement(OFX_V1);
  assert.deepEqual(p.rows.map((r) => [r.posted_on, r.amount_cents, r.fitid, r.payee, r.memo]), [['2026-03-02', -4510n, 'F1', 'LOWES & CO', 'Store 12'], ['2026-03-03', 100000n, 'F2', 'DEPOSIT', '']]);
  assert.equal(p.errors.length, 1);
  assert.deepEqual(p.ledger_balance, { cents: 500025n, as_of: '2026-03-10' });
});

test('ofx: XML form works; foreign currency, DOCTYPE, no OFX and no transactions are refused', () => {
  const xml = '<?xml version="1.0"?><OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD</CURDEF><BANKTRANLIST><STMTTRN><DTPOSTED>20260302</DTPOSTED><TRNAMT>-5.00</TRNAMT><FITID>X1</FITID><NAME>Fuel</NAME></STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>';
  assert.equal(parseStatement(xml).rows[0].amount_cents, -500n);
  assert.throws(() => parseOfxStatement(xml.replace('<CURDEF>USD', '<CURDEF>CAD')), /US dollars only/);
  assert.throws(() => parseOfxStatement('<!DOCTYPE x [<!ENTITY a "b">]>' + xml), /DOCTYPE or ENTITY/);
  assert.throws(() => parseOfxStatement('hello'), /not an OFX/);
  assert.throws(() => parseOfxStatement('<OFX><BANKMSGSRSV1></BANKMSGSRSV1></OFX>'), /No transactions/);
});

test('dedupe keys: FITID wins; identical lines without one are numbered so two coffees both import and a re-import repeats the keys', () => {
  const rows = () => [{ posted_on: '2026-03-01', amount_cents: -500n, payee: 'Coffee', fitid: '' }, { posted_on: '2026-03-01', amount_cents: -500n, payee: 'COFFEE', fitid: '' }, { posted_on: '2026-03-01', amount_cents: -500n, payee: 'Tea', fitid: '' }, { posted_on: '2026-03-02', amount_cents: 100n, payee: 'x', fitid: 'F9' }];
  const a = addDedupeKeys(7, rows()); const b = addDedupeKeys(7, rows());
  assert.equal(new Set(a.map((r) => r.dedupe_key)).size, 4, 'all four distinct');
  assert.deepEqual(a.map((r) => r.dedupe_key), b.map((r) => r.dedupe_key), 'same file, same keys');
  assert.notEqual(addDedupeKeys(8, rows())[3].dedupe_key, a[3].dedupe_key, 'another bank account never collides');
  const dupFit = addDedupeKeys(7, [{ posted_on: '2026-03-02', amount_cents: 1n, payee: 'a', fitid: 'F' }, { posted_on: '2026-03-02', amount_cents: 1n, payee: 'a', fitid: 'F' }]);
  assert.equal(dupFit[0].dedupe_key, dupFit[1].dedupe_key, 'a FITID repeated inside one file is the same line');
});

test('file hash ignores a BOM and line endings, and differs when a character changes', () => {
  assert.equal(fileHash('a,b\r\n1,2\r\n'), fileHash('\ufeffa,b\n1,2\n'));
  assert.notEqual(fileHash('a,b\n1,2\n'), fileHash('a,b\n1,3\n'));
});

test('dedupe keys on CSV: a repeated Reference value (POS) with a different date or amount is a different line', () => {
  const rows = () => [{ posted_on: '2026-03-03', amount_cents: -500n, payee: 'COFFEE', fitid: 'POS' }, { posted_on: '2026-03-04', amount_cents: -4000n, payee: 'GAS', fitid: 'POS' }, { posted_on: '2026-03-04', amount_cents: -4000n, payee: 'GAS', fitid: 'POS' }];
  const a = addDedupeKeys(7, rows(), { format: 'csv' });
  assert.equal(new Set(a.map((r) => r.dedupe_key)).size, 3, 'three lines, three keys');
  assert.deepEqual(a.map((r) => r.dedupe_key), addDedupeKeys(7, rows(), { format: 'csv' }).map((r) => r.dedupe_key), 'same file, same keys');
  const ofx = addDedupeKeys(7, rows(), { format: 'ofx' });
  assert.equal(new Set(ofx.map((r) => r.dedupe_key)).size, 1, 'an OFX FITID stays the unique id');
});
