// test/gates.sql.test.js - SQL extraction helpers behind scripts/gates.mjs (no DB).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractQueries, tablesIn, normalize, hash12 } from '../scripts/gates/sql.mjs';

test('extracts single, double and backtick literals with 1-based lines', () => {
  const src = "const a = 1;\nawait q('SELECT 1 FROM a');\nawait q(\"SELECT 2 FROM b\");\nawait conn.query(`SELECT 3 FROM c`);";
  assert.deepEqual(extractQueries(src), [
    { line: 2, sql: 'SELECT 1 FROM a', dynamic: false },
    { line: 3, sql: 'SELECT 2 FROM b', dynamic: false },
    { line: 4, sql: 'SELECT 3 FROM c', dynamic: false },
  ]);
});

test('template interpolations become ? and mark the query dynamic', () => {
  const [x] = extractQueries('await q(`SELECT ${cols} FROM a WHERE ${w}`, args)');
  assert.deepEqual(x, { line: 1, sql: 'SELECT ? FROM a WHERE ?', dynamic: true });
});

test('nested template inside an interpolation ends at the right backtick', () => {
  const [x] = extractQueries("q(`SELECT 1 FROM t WHERE x = ${y ? 'a' : `b${z}`}`); q('SELECT 2 FROM u')");
  assert.equal(x.sql, 'SELECT 1 FROM t WHERE x = ?');
  assert.equal(extractQueries("q(`SELECT 1 FROM t WHERE x = ${y ? 'a' : `b${z}`}`); q('SELECT 2 FROM u')").length, 2);
});

test('escaped quotes stay inside the literal', () => {
  const [x] = extractQueries("q('SELECT \\'x\\' FROM t')");
  assert.equal(x.sql, "SELECT \\'x\\' FROM t");
});

test('every DB call style is read (db.run/get/all, one, run, exec, .execute); non-SQL strings are not', () => {
  const src = [
    "await db.run('UPDATE a SET x = 1')",
    "await db.get(`SELECT * FROM b`)",
    "await db.all(\"SELECT * FROM c\")",
    "await one('SELECT 1 FROM d')",
    "await run('DELETE FROM e')",
    "await exec('INSERT INTO f (x) VALUES (1)')",
    "await conn.execute('REPLACE INTO g (x) VALUES (1)')",
    "await db.get('WITH t AS (SELECT 1) SELECT * FROM t')",
    "app.get('/api/v1/jobs', h); headers.get('x-id'); map.get(key)",
  ].join('\n');
  assert.deepEqual(extractQueries(src).map((x) => x.line), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('a variable first argument extracts nothing; other .query-like names are ignored', () => {
  assert.deepEqual(extractQueries('await q(sql, []); seq(`x`); faq("y")'), []);
});

test('tablesIn finds FROM/JOIN/UPDATE/INTO/DELETE FROM tables, sorted and unique', () => {
  assert.deepEqual(tablesIn('SELECT * FROM a x JOIN b ON b.id = x.b_id WHERE id IN (SELECT id FROM c) AND z IN (SELECT 1 FROM a)'), ['a', 'b', 'c']);
  assert.deepEqual(tablesIn('INSERT INTO `d` (x) VALUES (?)'), ['d']);
  assert.deepEqual(tablesIn('INSERT INTO d (x) VALUES (?) ON DUPLICATE KEY UPDATE x = VALUES(x)'), ['d']);
  assert.deepEqual(tablesIn('UPDATE e SET x = 1'), ['e']);
  assert.deepEqual(tablesIn('DELETE FROM f WHERE id = ?'), ['f']);
});

test('normalize ignores whitespace and literal values; hash12 is 12 hex chars', () => {
  assert.equal(normalize("SELECT  *\n FROM a WHERE x = 'p'"), normalize("select * from a where x = 'q'"));
  assert.match(hash12('abc'), /^[0-9a-f]{12}$/);
});

test('extractor (review fix): method-style .q/.one/.get(...) calls are read', () => {
  const src = "await db.q('SELECT 1 FROM a');\nawait tx.one('SELECT 2 FROM b');\nawait this.get(`SELECT 3 FROM c`);";
  assert.deepEqual(extractQueries(src).map((x) => x.line), [1, 2, 3]);
});
