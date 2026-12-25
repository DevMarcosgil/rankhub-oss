// test/quiet.test.js - test-output digest and the PreToolUse rewrite rule (no DB).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../scripts/quiet/digest.mjs';
import { rewrite } from '../.claude/hooks/quiet-rewrite.mjs';

test('digest (TAP) keeps a failure buried mid-output and the summary', () => {
  const noise = Array.from({ length: 5000 }, (_, i) => `ok ${i} - passing thing ${i}`);
  noise.splice(2500, 0, 'not ok 2500 - books posts reversal', '  ---', "  error: 'Expected 100 got 90'", '  location: test/books.post.test.js:42', '  ...');
  const text = noise.concat(['# tests 5001', '# pass 5000', '# fail 1']).join('\n');
  const d = digest(text);
  assert.ok(d.length <= 4000);
  assert.match(d, /not ok 2500 - books posts reversal/);
  assert.match(d, /Expected 100 got 90/);
  assert.match(d, /books\.post\.test\.js:42/);
  assert.match(d, /# fail 1/);
});

test('digest (spec reporter) keeps the failing-tests block without node internals', () => {
  const noise = Array.from({ length: 5000 }, (_, i) => `✔ passing thing ${i} (0.1ms)`);
  const text = noise.concat([
    'ℹ tests 5001', 'ℹ pass 5000', 'ℹ fail 1', '',
    '✖ failing tests:', '',
    'test at test\books.post.test.js:42:1',
    '✖ books posts reversal (1.2ms)',
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '  90 !== 100',
    '      at TestContext.<anonymous> (file:///A:/x/test/books.post.test.js:42:41)',
    '      at Test.runInAsyncScope (node:async_hooks:227:14)',
    '      at Test.run (node:internal/test_runner/test:1382:25)',
  ]).join('\n');
  const d = digest(text);
  assert.ok(d.length <= 4000);
  assert.match(d, /books\.post\.test\.js:42/);
  assert.match(d, /books posts reversal/);
  assert.match(d, /90 !== 100/);
  assert.match(d, /ℹ fail 1/);
  assert.doesNotMatch(d, /node:internal|node:async_hooks/);
  assert.doesNotMatch(d, /passing thing 10 /);
});

test('rewrite wraps plain test commands only', () => {
  assert.equal(rewrite('node --test test/a.test.js'), 'node scripts/quiet.mjs -- node --test test/a.test.js');
  assert.equal(rewrite('npm test'), 'node scripts/quiet.mjs -- npm test');
  for (const c of ['node --test test/a.test.js 2>&1 | tail -5', 'npm test && echo done', 'node --test x; ls',
    'node --test $(ls test/*.js)', 'node scripts/quiet.mjs -- npm test', 'grep -r foo src', 'node --test > out.txt']) {
    assert.equal(rewrite(c), null, c);
  }
});

test('quiet.mjs passes the exit code through and points at the full log', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, ['scripts/quiet.mjs', '--', 'node', '-e', 'console.log(1);process.exit(3)'], { encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.match(r.stdout, /\[full output: \.claude\/logs\/.+\.log \(\d+ chars\); exit 3\]/);
});

// --- final-review fixes ---
import { spawnSync as run } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync as wf } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const realOutput = (body, reporter) => {
  const dir = mkdtempSync(join(tmpdir(), 'quiet-'));
  const f = join(dir, 'x.test.mjs');
  wf(f, body);
  // Drop the runner's own context var, or node refuses to run a nested --test.
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const r = run(process.execPath, ['--test', `--test-reporter=${reporter}`, f], { encoding: 'utf8', env });
  return `${r.stdout}${r.stderr}`;
};

for (const reporter of ['tap', 'spec']) {
  test(`digest (${reporter}) shows the cause when a test file crashes before running`, () => {
    const d = digest(realOutput("import { test } from 'node:test';\nconst x = ;\n", reporter));
    assert.match(d, /SyntaxError/);
  });

  test(`digest (${reporter}) with 40 failures keeps summary, full first assertion and a remaining count`, () => {
    const body = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n" +
      Array.from({ length: 40 }, (_, i) => `test('case ${i}', () => assert.deepEqual({ a: 0, b: 'x', c: [1, 2, 3] }, { a: ${i + 1}, b: 'x', c: [1, 2, 3] }));`).join('\n');
    const d = digest(realOutput(body, reporter));
    assert.ok(d.length <= 4000, `length ${d.length}`);
    assert.match(d, /fail 40/);
    assert.match(d, /case 0/);
    assert.match(d, /a: 1/); // expected side of the first diff survives
    assert.match(d, /more failures/);
  });
}

test('rewrite keeps env-var prefixes (AGENTS.md rule 12 form) and rejects multi-line commands', () => {
  assert.equal(rewrite('TEST_DATABASE_URL=mysql://u:p@127.0.0.1:3307/rankhub_test_me node --test test/a.test.js'),
    'TEST_DATABASE_URL=mysql://u:p@127.0.0.1:3307/rankhub_test_me node scripts/quiet.mjs -- node --test test/a.test.js');
  assert.equal(rewrite('A=1 B=2 npm test'), 'A=1 B=2 node scripts/quiet.mjs -- npm test');
  assert.equal(rewrite('node --test a.test.js\nrm -rf x'), null);
});

test('quiet.mjs keeps a quoted argument with spaces as one argument', () => {
  const r = run(process.execPath, ['scripts/quiet.mjs', '--', 'node', '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'books posts'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /\["books posts"\]/);
});

test('quiet.mjs reports why a run produced no exit code', () => {
  const r = run(process.execPath, ['scripts/quiet.mjs', '--', 'no-such-binary-xyz'], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /error ENOENT/);
});

function ciRun(body) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-report-'));
  const file = join(dir, 'example.test.mjs');
  try {
    wf(file, body);
    const env = { ...process.env, GITHUB_ACTIONS: 'true' };
    delete env.NODE_TEST_CONTEXT;
    return run(process.execPath, ['--test', '--test-concurrency=1',
      '--test-reporter=./scripts/quiet/ci-reporter.mjs', file], { encoding: 'utf8', env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('CI report preserves a nonzero exit, all failures, locations and totals despite a huge diff', () => {
  const result = ciRun([
    "import { test } from 'node:test';",
    "test('first', () => { throw Error('wrong status ' + 'x'.repeat(100000)) });",
    "test('ok', () => {});",
    "test('last', () => { throw Error('missing row') });",
  ].join('\n'));
  assert.equal(result.status, 1);
  assert.match(result.stdout, /example\.test\.mjs:2.*first.*wrong status/);
  assert.match(result.stdout, /example\.test\.mjs:4.*last.*missing row/);
  assert.match(result.stdout, /# tests 3\n# suites 0\n# pass 1\n# fail 2/);
  assert.ok(result.stdout.length < 2000);
});

test('CI report distinguishes a file crash from a passing run', () => {
  const crash = ciRun('const x = ;');
  assert.equal(crash.status, 1);
  assert.match(crash.stdout, /SyntaxError/);
  assert.match(crash.stdout, /# fail 1/);
  const pass = ciRun("import { test } from 'node:test'; test('green', () => {});");
  assert.equal(pass.status, 0);
  assert.match(pass.stdout, /# pass 1\n# fail 0\n# cancelled 0\n# skipped 0/);
});
