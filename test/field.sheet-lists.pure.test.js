// test/field.sheet-lists.pure.test.js — the Roofing Books dropdowns mirrored into RankHub (src/field/sheet-lists.js).
// No database, no network. The grid shapes below are what spreadsheets.get(includeGridData=true) returns.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const L = await import('../src/field/sheet-lists.js');

const grid = (cells, startColumn = 0) => ({ data: [{ startRow: 4, startColumn, rowData: [{ values: cells }] }] });
const list = (values, strict) => ({ dataValidation: { condition: { type: 'ONE_OF_LIST', values: values.map(v => ({ userEnteredValue: v })) }, strict, showCustomUi: true } });
const range = (f, strict) => ({ dataValidation: { condition: { type: 'ONE_OF_RANGE', values: [{ userEnteredValue: f }] }, strict } });

test('rulesOfGrid: a list rule, a range rule, a strict flag, no rule, and a non-list rule', () => {
  const rules = L.rulesOfGrid(grid([
    list(['Acme Roofing', 'Acme Property Services'], true), // A Company
    list(['Needs Bid', 'Paid', 'Canceled'], true),                    // B Status
    {}, { formattedValue: '2/2/26' },                                 // C, D (no rule)
    range('=Settings!$A$2:$A$20'),                                    // E (warning only)
    { dataValidation: { condition: { type: 'DATE_IS_VALID' }, strict: true } }, // F: not a list
    list([' Repair ', 'repair', 'Reroof', ''], false),                // G: trimmed, deduped case-insensitively, blanks dropped
  ]));
  assert.deepEqual(rules[0], { values: ['Acme Roofing', 'Acme Property Services'], strict: true });
  assert.deepEqual(rules[1], { values: ['Needs Bid', 'Paid', 'Canceled'], strict: true });
  assert.equal(rules[2], undefined); assert.equal(rules[3], undefined);
  assert.deepEqual(rules[4], { range: 'Settings!A2:A20', strict: false });
  assert.equal(rules[5], undefined, 'a date rule is not a dropdown');
  assert.deepEqual(rules[6], { values: ['Repair', 'Reroof'], strict: false });
});

test('rulesOfGrid honours startColumn and keeps the first rule seen on a column', () => {
  const rules = L.rulesOfGrid({ data: [
    { startColumn: 3, rowData: [{ values: [list(['a'], true)] }, { values: [list(['b'], false)] }] },
  ] });
  assert.deepEqual(Object.keys(rules), ['3']);
  assert.deepEqual(rules[3], { values: ['a'], strict: true });
});

test('rangeOfFormula: quoted and plain tab names, dollar signs dropped, junk refused', () => {
  assert.equal(L.rangeOfFormula("='2. Customer / Job Master List'!$E$15:$E"), "'2. Customer / Job Master List'!E15:E");
  assert.equal(L.rangeOfFormula('=Settings!$B$2:$B$20'), 'Settings!B2:B20');
  assert.equal(L.rangeOfFormula('Settings!B2:B20'), 'Settings!B2:B20');
  assert.equal(L.rangeOfFormula('=SUM(A1)'), '');
  assert.equal(L.rangeOfFormula(''), '');
});

test('listsOfTab: columns are keyed by app field through the header map; a range takes the fetched values', () => {
  const rules = { 0: { values: ['CRR', 'CPS'], strict: true }, 9: { values: ['Repair', 'Warranty', 'Reroof'], strict: true }, 10: { range: 'Settings!A2:A20', strict: false }, 11: { range: 'Settings!B2:B20', strict: false } };
  const cols = { company: 0, status: 1, job_code: 4, type: 9, lead_source: 10, sales_rep: 11 };
  const out = L.listsOfTab('master', rules, cols, { 'Settings!A2:A20': ['Referral', 'Google / Search', '', 'Referral'], 'Settings!B2:B20': [] });
  assert.deepEqual(out, {
    company: { values: ['CRR', 'CPS'], strict: true },
    type: { values: ['Repair', 'Warranty', 'Reroof'], strict: true },
    lead_source: { values: ['Referral', 'Google / Search'], strict: false },
  }, 'status has no rule here, sales_rep resolved to nothing, so neither is a list');
  assert.deepEqual(L.listsOfTab('ap', { 3: { values: ['ABC Supply', 'Beacon'], strict: false } }, { job_code: 2, supplier: 3 }), { supplier: { values: ['ABC Supply', 'Beacon'], strict: false } });
});

test('parseLists is lenient: bad JSON, unknown tabs and fields, empty lists are dropped', () => {
  assert.deepEqual(L.parseLists(null), {});
  assert.deepEqual(L.parseLists('{not json'), {});
  const j = JSON.stringify({ master: { company: { values: ['CRR'], strict: 1 }, nope: { values: ['x'] }, type: { values: [] } }, other: { supplier: { values: ['A'] } } });
  assert.deepEqual(L.parseLists(j), { master: { company: { values: ['CRR'], strict: true } } });
});

test('checkList / offList / optionsFor: strict refuses, warning allows, both return the list spelling, blank is fine', () => {
  const lists = { master: { company: { values: ['Acme Roofing', 'Acme Property Services'], strict: true }, lead_source: { values: ['Referral', 'Yelp'], strict: false } } };
  assert.equal(L.checkList(lists, 'master', 'company', 'Acme Roofing'), 'Acme Roofing');
  assert.equal(L.checkList(lists, 'master', 'company', ''), '');
  assert.throws(() => L.checkList(lists, 'master', 'company', 'Vivid'), /Company must be one of the Roofing Books dropdown: Acme Roofing, Acme Property Services/);
  assert.equal(L.checkList(lists, 'master', 'lead_source', 'Door Knocking'), 'Door Knocking', 'a warning-only list keeps the typed value');
  assert.equal(L.checkList(lists, 'master', 'lead_source', 'yelp'), 'Yelp');
  assert.equal(L.checkList(lists, 'master', 'crew', 'Crew A'), 'Crew A', 'no list, no check');
  assert.equal(L.checkList({}, 'master', 'company', 'Anything'), 'Anything');
  assert.equal(L.offList(lists, 'master', 'company', 'Vivid'), 'Company "Vivid" is not in the Roofing Books dropdown (Acme Roofing, Acme Property Services)');
  assert.equal(L.offList(lists, 'master', 'company', 'Acme Property Services'), null);
  assert.equal(L.offList(lists, 'master', 'lead_source', 'Door Knocking'), null, 'a warning list never holds');
  assert.deepEqual(L.optionsFor(lists, 'master', 'company', 'Vivid'), { values: ['Acme Roofing', 'Acme Property Services'], strict: true, off: 'Vivid' });
  assert.deepEqual(L.optionsFor(lists, 'master', 'company', 'Acme Roofing'), { values: ['Acme Roofing', 'Acme Property Services'], strict: true, off: '' });
  assert.equal(L.optionsFor(lists, 'master', 'crew', 'x'), null);
});

test('review fixes: Status is never a gated field; a list past the cap loses strict; a row-shaped range flattens', () => {
  assert.deepEqual(L.HOLD_FIELDS, { master: ['company', 'type', 'lead_source', 'sales_rep', 'crew'], ap: ['supplier'] });
  assert.equal(L.offList({ master: { status: { values: ['Paid'], strict: true } } }, 'master', 'status', 'Waiting'), 'Status "Waiting" is not in the Roofing Books dropdown (Paid)', 'offList itself still answers; callers gate on HOLD_FIELDS');
  const big = Array.from({ length: 1200 }, (_, i) => `Supplier ${i}`);
  const out = L.listsOfTab('ap', { 3: { values: big, strict: true } }, { supplier: 3 });
  assert.equal(out.supplier.values.length, 1000);
  assert.equal(out.supplier.strict, false, 'a truncated list must never refuse a value the sheet allows');
});
