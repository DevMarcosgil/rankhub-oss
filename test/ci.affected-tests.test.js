// scripts/affected-tests.mjs: which tests a push runs in CI. Pure, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pick, ALWAYS } from '../scripts/affected-tests.mjs';

const tests = [
  { path: 'test/api.catalog.test.js', text: "import('../src/ia.js')" },
  { path: 'test/mcp-r14.test.js', text: "import('../src/api/mcp-tools.js')" },
  { path: 'test/crm.docs.test.js', text: "import('../src/crm/contract-w63.js')" },
  { path: 'test/crm.phone.test.js', text: "import('../src/crm/phone.js')" },
  { path: 'test/field.jobs.test.js', text: "import('../src/field/jobs.js')" },
];

test('a docs-only change runs nothing', () => {
  assert.deepEqual(pick(['docs/MAP.md', 'CHANGELOG.md'], tests), { all: false, files: [] });
});

test('a shared file runs the full suite', () => {
  for (const f of ['src/security.js', 'package.json', 'test/helpers.js', '.github/workflows/test.yml', 'views/layout/main.ejs']) {
    assert.equal(pick([f], tests).all, true, f);
  }
});

test('a changed test runs itself plus the always set', () => {
  const r = pick(['test/field.jobs.test.js'], tests);
  assert.deepEqual(r.files, [...ALWAYS, 'test/field.jobs.test.js'].sort());
});

test('a changed source file runs the tests that name it', () => {
  const r = pick(['src/crm/contract-w63.js'], tests);
  assert.equal(r.all, false);
  assert.ok(r.files.includes('test/crm.docs.test.js'));
  assert.ok(!r.files.includes('test/crm.phone.test.js') && !r.files.includes('test/field.jobs.test.js'));
});

test('a file no test names runs every test of its area', () => {
  const r = pick(['views/crm/brand-new-page.ejs'], tests);
  assert.ok(r.files.includes('test/crm.docs.test.js') && r.files.includes('test/crm.phone.test.js'));
  assert.ok(!r.files.includes('test/field.jobs.test.js'));
});

test('a file with no area and no test falls back to the full suite', () => {
  assert.equal(pick(['src/brandnewthing.js'], tests).all, true);
});

test('a migration picks only the always set; with its source file it adds the tests of that file', () => {
  assert.deepEqual(pick(['migrations/377_x.sql'], tests).files, [...ALWAYS].sort());
  const r = pick(['migrations/377_x.sql', 'src/crm/phone.js'], tests);
  assert.ok(!r.all && r.files.includes('test/crm.phone.test.js'));
});

test('a tool or route file takes its area from the file name', () => {
  const r = pick(['src/tools/crm-brand-new.js'], tests);
  assert.ok(!r.all && r.files.includes('test/crm.docs.test.js') && !r.files.includes('test/field.jobs.test.js'));
});
