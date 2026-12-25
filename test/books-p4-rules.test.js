// test/books-p4-rules.test.js — Books PR 4 Task 3: categorisation rules. Priority order, direction, amount range, bank
// scope, the owner-only auto_add flag, the 90-day dry run, validation, and the standing rule that a rule with auto_add=0
// never posts. (auto_add=1 posting is Task 5.)
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const rules = await import('../src/books/bank-rules.js');
const { makeBook, bankFor, csv, importCsv, lines, journalCount } = await import('./books-p4-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const line = (o) => ({ bank_account_id: 1, amount_cents: -1000, payee: 'SHELL OIL 123', memo: '', ...o });
const rule = (o) => ({ id: 1, active: 1, bank_account_id: 0, direction: 'any', contains: '', amount_min_cents: 0, amount_max_cents: 0, priority: 100, ...o });

test('ruleMatches (pure): text is a case-insensitive substring of payee + memo, never a pattern', () => {
  assert.ok(rules.ruleMatches(rule({ contains: 'shell' }), line()));
  assert.ok(rules.ruleMatches(rule({ contains: 'oil 12' }), line()));
  assert.ok(rules.ruleMatches(rule({ contains: 'store 9' }), line({ memo: 'Store 9' })));
  assert.ok(!rules.ruleMatches(rule({ contains: 'exxon' }), line()));
  assert.ok(!rules.ruleMatches(rule({ contains: 'shell.*' }), line()), 'regex characters are plain text');
  assert.ok(!rules.ruleMatches(rule({ contains: '%' }), line()), 'LIKE wildcards are plain text');
  assert.ok(!rules.ruleMatches(rule({ contains: 'shell', active: 0 }), line()), 'an inactive rule never matches');
});

test('ruleMatches (pure): direction, absolute amount range (max 0 = none) and bank scope', () => {
  assert.ok(rules.ruleMatches(rule({ contains: 'shell', direction: 'out' }), line()));
  assert.ok(!rules.ruleMatches(rule({ contains: 'shell', direction: 'in' }), line()));
  assert.ok(rules.ruleMatches(rule({ contains: 'shell', direction: 'in' }), line({ amount_cents: 500 })));
  assert.ok(rules.ruleMatches(rule({ amount_min_cents: 1000, amount_max_cents: 1000 }), line()), 'both ends are inclusive');
  assert.ok(!rules.ruleMatches(rule({ amount_min_cents: 1001 }), line()));
  assert.ok(!rules.ruleMatches(rule({ amount_max_cents: 999 }), line()));
  assert.ok(rules.ruleMatches(rule({ amount_min_cents: 500 }), line({ amount_cents: -99999999 })), 'no upper bound when max is 0');
  assert.ok(rules.ruleMatches(rule({ bank_account_id: 1, contains: 'shell' }), line()));
  assert.ok(!rules.ruleMatches(rule({ bank_account_id: 2, contains: 'shell' }), line()));
});

test('firstMatch (pure): lowest priority number wins, then the older rule', () => {
  const a = rule({ id: 5, contains: 'shell', priority: 50 }); const b = rule({ id: 3, contains: 'oil', priority: 50 }); const c = rule({ id: 9, contains: 'shell', priority: 10 });
  assert.equal(rules.firstMatch([a, b], line()).id, 3);
  assert.equal(rules.firstMatch([a, b, c], line()).id, 9);
  assert.equal(rules.firstMatch([a], line({ payee: 'NOPE' })), null);
});

test('saveRule validates: a condition, a real active category, no A/R, A/P or Undeposited Funds, and auto_add only for books.close', async () => {
  const t = await makeBook('rules-valid@example.com'); const o = await makeBook('rules-valid-o@example.com');
  const fuel = await t.acct('6150'); const bank = await bankFor(t);
  const base = { name: 'Fuel', contains: 'shell', account_id: fuel };
  assert.ok((await rules.saveRule(t.s, base)).id);
  await assert.rejects(rules.saveRule(t.s, { ...base, contains: '' }), /text to look for or an amount range/);
  await assert.rejects(rules.saveRule(t.s, { ...base, account_id: await t.acct('1100') }), /settled by matching/);
  await assert.rejects(rules.saveRule(t.s, { ...base, account_id: await t.acct('2000') }), /settled by matching/);
  await assert.rejects(rules.saveRule(t.s, { ...base, account_id: await t.acct('1050') }), /settled by matching/);
  await assert.rejects(rules.saveRule(t.s, { ...base, account_id: await o.acct('6150') }), /not in this book/);
  await assert.rejects(rules.saveRule(t.s, { ...base, bank_account_id: 999999 }), /not in this book/);
  await assert.rejects(rules.saveRule(t.s, { ...base, account_id: await t.acct('1000'), bank_account_id: bank }), /itself/);
  await assert.rejects(rules.saveRule(t.s, { ...base, amount_min: '10', amount_max: '5' }), /smallest amount is more/);
  await assert.rejects(rules.saveRule(t.s, { ...base, amount_min: '-5' }), /cannot be negative/);
  await assert.rejects(rules.saveRule(t.s, { ...base, amount_max: '12.005' }), /decimal places/);
  await assert.rejects(rules.saveRule(t.s, { ...base, priority: '0' }), /Priority/);
  await assert.rejects(rules.saveRule(t.s, { ...base, contact_id: 99999 }), /not in this book/);
  await assert.rejects(rules.saveRule(t.s, { ...base, job_id: 99999 }), /not in this book/);
  await assert.rejects(rules.saveRule(t.s, { ...base, auto_add: '1' }), /Only an owner/);
  const auto = await rules.saveRule(t.s, { ...base, name: 'Auto', auto_add: '1' }, { mayAutoAdd: true });
  assert.equal((await rules.listRules(t.s)).find((r) => r.id === auto.id).auto_add, true);
  await assert.rejects(rules.saveRule(t.s, { ...base, id: auto.id, auto_add: '1' }), /Only an owner/, 'a member cannot keep auto_add on either');
  await rules.saveRule(t.s, { ...base, id: auto.id, auto_add: '0' });
  assert.equal((await rules.listRules(t.s)).find((r) => r.id === auto.id).auto_add, false, 'a member may turn it off');
  await q('UPDATE books_accounts SET active=0 WHERE id=?', [fuel]);
  await assert.rejects(rules.saveRule(t.s, base), /inactive/);
  assert.equal((await rules.listRules(t.s)).length, 2);
  assert.equal((await rules.listRules(o.s)).length, 0, 'another book sees none');
});

test('edit and delete are scoped to the book; delete clears the suggestion on new lines only', async () => {
  const t = await makeBook('rules-edit@example.com'); const o = await makeBook('rules-edit-o@example.com');
  const id = await bankFor(t);
  const r = await rules.saveRule(t.s, { name: 'Fuel', contains: 'fuel', account_id: await t.acct('6150') });
  await importCsv(t, id, csv([['2026-03-01', 'FUEL STOP', '-20.00', 'A']]));
  assert.equal(Number((await lines(t.projectId))[0].rule_id), r.id, 'a rule that matches at import time is suggested on the line');
  assert.equal((await lines(t.projectId))[0].status, 'new', 'and the line stays new (auto_add=0 posts nothing)');
  assert.equal(await journalCount(t.projectId), 0);
  await assert.rejects(rules.saveRule(o.s, { id: r.id, name: 'x', contains: 'x', account_id: await o.acct('6150') }), /Rule not found/);
  await assert.rejects(rules.deleteRule(o.s, { id: r.id }), /Rule not found/);
  await rules.saveRule(t.s, { id: r.id, name: 'Fuel stops', contains: 'fuel', account_id: await t.acct('6150'), priority: '20' });
  assert.equal((await rules.listRules(t.s))[0].priority, 20);
  await rules.deleteRule(t.s, { id: r.id });
  assert.equal(Number((await lines(t.projectId))[0].rule_id), 0);
  assert.equal((await rules.listRules(t.s)).length, 0);
});

test('applyRules re-suggests for NEW lines only and changes nothing else', async () => {
  const t = await makeBook('rules-apply@example.com');
  const id = await bankFor(t);
  await importCsv(t, id, csv([['2026-03-01', 'FUEL STOP', '-20.00', 'A'], ['2026-03-02', 'LOWES', '-90.00', 'B']]));
  const r = (await rules.saveRule(t.s, { name: 'Fuel', contains: 'fuel', account_id: await t.acct('6150') })).id;
  assert.deepEqual(await rules.applyRules(t.s, { bank_account_id: id }), { checked: 2, changed: 1 });
  assert.deepEqual((await lines(t.projectId)).map((l) => Number(l.rule_id)), [r, 0]);
  await q("UPDATE books_bank_lines SET status='excluded' WHERE project_id=? AND fitid='A'", [t.projectId]);
  await rules.saveRule(t.s, { id: r, name: 'Fuel', contains: 'nomatch', account_id: await t.acct('6150') });
  assert.deepEqual(await rules.applyRules(t.s, {}), { checked: 1, changed: 0 }, 'the excluded line is left alone');
  assert.equal(await journalCount(t.projectId), 0, 'a rule never posts');
});

test('90-day dry run: counts what the rule would catch in the window, names the rule that would still win, writes nothing', async () => {
  const t = await makeBook('rules-test@example.com');
  const id = await bankFor(t);
  await importCsv(t, id, csv([
    ['2026-06-20', 'SHELL OIL', '-30.00', 'A'], ['2026-05-02', 'SHELL OIL', '-31.00', 'B'], ['2026-04-02', 'SHELL OIL', '-32.00', 'C'],
    ['2026-03-30', 'SHELL OIL', '-33.00', 'OLD'], ['2026-06-21', 'DEPOSIT SHELL REFUND', '10.00', 'D'], ['2026-06-22', 'LOWES', '-9.00', 'E']]));
  const high = (await rules.saveRule(t.s, { name: 'Big shell', contains: 'shell', amount_min: '31', direction: 'out', account_id: await t.acct('6150'), priority: 5 })).id;
  const draft = { name: 'Any shell', contains: 'shell', account_id: await t.acct('6150'), priority: 50 };
  const r = await rules.testRule(t.s, draft, { today: '2026-06-30' });
  assert.equal(r.days, 90); assert.equal(r.from, '2026-04-01');
  assert.equal(r.lines_checked, 5, 'the 2026-03-30 line is outside the 90 days');
  assert.equal(r.count, 4);
  assert.deepEqual([r.wins, r.beaten], [2, 2], 'the 31.00 and 32.00 lines go to the higher-priority rule');
  assert.deepEqual(r.matches.filter((m) => !m.wins).map((m) => [m.amount_cents, m.beaten_by.name]).sort((x, y) => x[0] - y[0]), [[-3200, 'Big shell'], [-3100, 'Big shell']]);
  assert.equal(r.truncated, false);
  const edit = await rules.testRule(t.s, { ...draft, id: high, priority: 5 }, { today: '2026-06-30' });
  assert.deepEqual([edit.count, edit.beaten], [4, 0], 'editing a saved rule tests the draft, not the stored copy');
  assert.equal(await one('SELECT COUNT(*) AS n FROM books_bank_rules WHERE project_id=?', [t.projectId]).then((x) => Number(x.n)), 1, 'the dry run saved nothing');
  assert.deepEqual((await lines(t.projectId)).map((l) => Number(l.rule_id)).filter(Boolean), [], 'and changed no line');
  await assert.rejects(rules.testRule(t.s, { ...draft, contains: '' }), /text to look for/);
});
