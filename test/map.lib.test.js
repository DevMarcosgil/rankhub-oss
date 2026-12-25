// test/map.lib.test.js - pure helpers behind scripts/map.mjs (no DB).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractRoutes, extractTableCandidates, migrationIndex, testImports, render } from '../scripts/map/lib.mjs';

test('routes: fastify app.<verb>(path), deduped and sorted', () => {
  const src = "app.post('/b', h);\napp.get('/api/v1/catalog', h);\napp.get(\"/api/v1/catalog\", h);";
  assert.deepEqual(extractRoutes(src), ['GET /api/v1/catalog', 'POST /b']);
});

test('table candidates: uppercase SQL keywords only', () => {
  const src = "db.query(`SELECT * FROM users u JOIN account_tokens t`);\nimport x from './y.js';\n// data from somewhere";
  assert.deepEqual(extractTableCandidates(src), ['account_tokens', 'users']);
});

test('migrations: duplicates, next number, created/altered tables', () => {
  const idx = migrationIndex([
    { name: '002_a.sql', sql: 'CREATE TABLE IF NOT EXISTS users (id INT);' },
    { name: '002_b.sql', sql: 'ALTER TABLE users ADD COLUMN x INT;' },
    { name: '225_books_bank.sql', sql: 'CREATE TABLE `bank_lines` (id INT);' },
  ]);
  assert.deepEqual(idx.duplicates, ['002']);
  assert.equal(idx.next, '226');
  assert.deepEqual(idx.tablesByMigration.get('225_books_bank.sql'), ['bank_lines']);
  assert.deepEqual(idx.tablesByMigration.get('002_b.sql'), ['users']);
});

test('test imports map to src paths', () => {
  const src = "import { a } from '../src/pm/approvals.js';\nconst m = await import(\"../src/db.js\");";
  assert.deepEqual(testImports(src), ['src/db.js', 'src/pm/approvals.js']);
});

test('render caps long test lists: first 3 then a total', () => {
  const tests = Array.from({ length: 40 }, (_, i) => `test/t${String(i).padStart(2, '0')}.test.js`);
  const out = render({ modules: [{ file: 'src/auth.js', routes: [], tables: ['users'], tests }],
    migrations: { duplicates: [], next: '001' } });
  assert.match(out, /test\/t00\.test\.js, test\/t01\.test\.js, test\/t02\.test\.js \+37 more \(40 tests\)/);
  assert.doesNotMatch(out, /t03\.test\.js/);
});

test('render is deterministic and lists duplicates + next', () => {
  const input = { modules: [{ file: 'src/a.js', routes: ['GET /x'], tables: ['users'], tests: ['test/a.test.js'] }],
    migrations: { duplicates: ['002'], next: '226' } };
  const a = render(input), b = render(input);
  assert.equal(a, b);
  assert.match(a, /Next free migration number: 226/);
  assert.match(a, /Duplicate migration numbers: 002/);
  assert.match(a, /src\/a\.js/);
  assert.doesNotMatch(a, /\d{4}-\d{2}-\d{2}T/);
});

test('migrations: words inside SQL comments never become tables', () => {
  const idx = migrationIndex([{ name: '300_x.sql', sql:
    "-- CREATE TABLE IF NOT EXISTS or one ADD COLUMN\n/* ALTER TABLE and\n   CREATE TABLE IF */\nCREATE TABLE IF NOT EXISTS real_t (id INT); -- ALTER TABLE or\n" }]);
  assert.deepEqual(idx.tablesByMigration.get('300_x.sql'), ['real_t']);
});

test('render sorts by code point, not locale (same order on Windows and Linux CI)', () => {
  const mods = ['src/a.js', 'src/B.js', 'src/_x.js'].map((file) => ({ file, routes: ['GET /x'], tables: [], tests: [] }));
  const out = render({ modules: mods, migrations: { duplicates: [], next: '001' } });
  const order = out.split('\n').filter((l) => l.startsWith('| src/')).map((l) => l.split(' | ')[0].slice(2));
  assert.deepEqual(order, ['src/B.js', 'src/_x.js', 'src/a.js']);
});
