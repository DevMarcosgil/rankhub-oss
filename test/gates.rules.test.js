// test/gates.rules.test.js - each gate rule: a fixture that must fail and a passing twin (no DB).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSchema } from '../scripts/gates/schema.mjs';
import scope from '../scripts/gates/rules/scope.mjs';
import money from '../scripts/gates/rules/money.mjs';
import migrations from '../scripts/gates/rules/migrations.mjs';
import books from '../scripts/gates/rules/books.mjs';
import tables from '../scripts/gates/rules/tables.mjs';

const MIGS = [
  { name: '001_core.sql', sql: 'CREATE TABLE IF NOT EXISTS jobs (id INT, workspace_id INT, project_id INT);\nCREATE TABLE job_photos (id INT, job_id INT);\nCREATE TABLE api_cache (k VARCHAR(9));\nCREATE TABLE mystery (id INT);' },
  { name: '002_more.sql', sql: 'ALTER TABLE jobs ADD COLUMN price_cents BIGINT;' },
];
const CLASSES = {
  shared: { api_cache: 'global cache' },
  via_parent: { job_photos: { parent: 'jobs', key: 'job_id', reason: 'photos belong to a job' }, mystery: { parent: 'unknown', key: '', reason: 'unclassified' } },
};
const facts = (over = {}) => {
  const migs = over.migrations ?? MIGS;
  return { srcFiles: [], migrations: migs, schema: parseSchema(migs), classes: CLASSES, cut: '002', ...over };
};
const src = (text) => [{ file: 'src/x.js', text }];

test('schema: columns from CREATE TABLE and ALTER TABLE ADD COLUMN', () => {
  const s = parseSchema(MIGS);
  assert.ok(s.tables.get('jobs').has('workspace_id'));
  assert.ok(s.tables.get('jobs').has('price_cents'));
  assert.deepEqual(s.columns.find((c) => c.name === 'price_cents'), { migration: '002_more.sql', num: '002', table: 'jobs', name: 'price_cents', type: 'BIGINT' });
});

test('scope: unscoped read of a scoped table fails; qualified workspace_id passes', () => {
  const bad = scope(facts({ srcFiles: src("await q('SELECT * FROM jobs WHERE id = ?', [id]);") }));
  assert.equal(bad.length, 1);
  assert.equal(bad[0].rule, 'scope');
  assert.equal(bad[0].line, 1);
  assert.match(bad[0].key, /^scope\|src\/x\.js\|jobs\|[0-9a-f]{12}$/);
  assert.deepEqual(scope(facts({ srcFiles: src("await q('SELECT * FROM jobs j WHERE j.workspace_id = ? AND id = ?', a);") })), []);
});

test('scope: project_id counts as scope on tables that have it; a bare id lookup still fails', () => {
  assert.deepEqual(scope(facts({ srcFiles: src("q('SELECT * FROM jobs WHERE project_id = ? AND id = ?', a)") })), []);
  assert.equal(scope(facts({ srcFiles: src("q('UPDATE jobs SET x = 1 WHERE id = ?', a)") })).length, 1);
});

test('scope: INSERT without workspace_id fails; dynamic templates are counted not flagged; shared ignored', () => {
  assert.equal(scope(facts({ srcFiles: src("q('INSERT INTO jobs (id) VALUES (?)')") })).length, 1);
  const f = facts({ srcFiles: src('q(`SELECT * FROM jobs WHERE ${where}`, a)') });
  assert.deepEqual(scope(f), []);
  assert.equal(f.dynamicCount, 1);
  assert.deepEqual(scope(facts({ srcFiles: src("q('SELECT * FROM api_cache WHERE k = ?')") })), []);
});

test('scope: via_parent tables must mention their key; parent unknown always fails', () => {
  assert.equal(scope(facts({ srcFiles: src("q('SELECT * FROM job_photos WHERE id = ?')") })).length, 1);
  assert.deepEqual(scope(facts({ srcFiles: src("q('SELECT * FROM job_photos WHERE job_id = ?')") })), []);
  assert.equal(scope(facts({ srcFiles: src("q('SELECT * FROM mystery WHERE id = ?')") })).length, 1);
});

test('money: new DECIMAL money column fails; *_cents integer and *_usd pass; old migrations ignored', () => {
  const add = (sql) => facts({ migrations: [...MIGS, { name: '003_new.sql', sql }] });
  assert.equal(money(add('ALTER TABLE jobs ADD COLUMN price DECIMAL(10,2);')).length, 1);
  assert.equal(money(add('ALTER TABLE jobs ADD COLUMN deposit_cents DECIMAL(10,2);')).length, 1);
  assert.deepEqual(money(add('ALTER TABLE jobs ADD COLUMN deposit_cents BIGINT NOT NULL DEFAULT 0;')), []);
  assert.deepEqual(money(add('ALTER TABLE jobs ADD COLUMN api_cost_usd DECIMAL(10,4);')), []);
  assert.deepEqual(money(add('ALTER TABLE realty_deals ADD COLUMN square_feet DECIMAL(12,2);')), []);
  assert.deepEqual(money(facts({ migrations: [{ name: '001_old.sql', sql: 'CREATE TABLE t (price DECIMAL(9,2));' }] })), []);
});

test('migrations: duplicate numbers and destructive SQL after the cut', () => {
  const dup = migrations(facts({ migrations: [...MIGS, { name: '002_other.sql', sql: '' }] }));
  assert.deepEqual(dup.map((v) => v.key), ['migrations|dup|002']);
  assert.equal(migrations(facts({ migrations: [...MIGS, { name: '003_x.sql', sql: 'ALTER TABLE jobs DROP COLUMN price_cents;' }] })).length, 1);
  assert.deepEqual(migrations(facts({ migrations: [{ name: '001_x.sql', sql: 'ALTER TABLE jobs DROP COLUMN a;' }] })), []);
  assert.deepEqual(migrations(facts({ migrations: [...MIGS, { name: '003_x.sql', sql: '-- never DROP COLUMN here\nALTER TABLE jobs ADD COLUMN b INT;' }] })), []);
});

test('books: UPDATE or DELETE of posted journal lines fails; locking the journal header passes', () => {
  assert.equal(books(facts({ srcFiles: src("q('UPDATE books_journal_lines SET debit_cents = 0 WHERE id = ?')") })).length, 1);
  assert.equal(books(facts({ srcFiles: src("q('DELETE FROM books_journal_lines WHERE journal_id = ?')") })).length, 1);
  assert.deepEqual(books(facts({ srcFiles: src("q('UPDATE books_journal SET locked = 1 WHERE id = ? AND workspace_id = ?')") })), []);
});

test('tables: a table without workspace_id must be classified', () => {
  const v = tables(facts({ migrations: [...MIGS, { name: '003_t.sql', sql: 'CREATE TABLE loose_rows (id INT);' }] }));
  assert.deepEqual(v.map((x) => x.key), ['tables|loose_rows']);
  assert.deepEqual(tables(facts()), []);
});

test('scope (review fix): a template whose WHERE is literal is not dynamic', () => {
  const f = facts({ srcFiles: src('q(`UPDATE jobs SET ${cols} WHERE id = ?`, a)') });
  assert.equal(scope(f).length, 1);
  const g = facts({ srcFiles: src('q(`SELECT * FROM jobs ${where}`, a)') });
  assert.deepEqual(scope(g), []);
  assert.equal(g.dynamicCount, 1);
});

test('scope (review fix): the key must filter, not just appear in a select list, SET clause or subquery', () => {
  assert.equal(scope(facts({ srcFiles: src("q('SELECT workspace_id FROM jobs WHERE id = ?')") })).length, 1);
  assert.equal(scope(facts({ srcFiles: src("q('UPDATE jobs SET x = 1 WHERE id = ? AND y IN (SELECT id FROM jobs WHERE workspace_id = ?)')") })).length, 1);
  assert.equal(scope(facts({ srcFiles: src("q('UPDATE jobs SET workspace_id = ? WHERE id = ?')") })).length, 1);
  assert.deepEqual(scope(facts({ srcFiles: src("q('SELECT j.* FROM jobs j JOIN api_cache c ON c.k = j.id AND j.workspace_id = ? WHERE j.id = ?')") })), []);
  assert.deepEqual(scope(facts({ srcFiles: src("q('INSERT INTO jobs (id, workspace_id) VALUES (?, ?)')") })), []);
  assert.deepEqual(scope(facts({ srcFiles: src("q('DELETE FROM job_photos WHERE job_id IN (?)')") })), []);
});
