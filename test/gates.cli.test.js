// test/gates.cli.test.js - scripts/gates.mjs end to end on a throwaway fixture repo (--root), no DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gates-'));
  for (const d of ['src', 'migrations', 'scripts/gates']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'migrations/001_jobs.sql'), 'CREATE TABLE jobs (id INT, workspace_id INT, project_id INT);');
  writeFileSync(join(root, 'scripts/gates/tables.json'), JSON.stringify({ shared: {}, via_parent: {} }));
  writeFileSync(join(root, 'src/a.js'), "await q('SELECT * FROM jobs WHERE workspace_id = ? AND id = ?', a);");
  return root;
}
const gates = (root, ...args) => spawnSync(process.execPath, ['scripts/gates.mjs', '--root', root, ...args], { encoding: 'utf8' });

test('clean repo passes; a new unscoped query fails with the rule named', () => {
  const root = fixture();
  const ok = gates(root);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(JSON.parse(ok.stdout).ok, true);
  writeFileSync(join(root, 'src/b.js'), "await q('SELECT * FROM jobs WHERE id = ?', a);");
  const bad = gates(root);
  assert.equal(bad.status, 1);
  const out = JSON.parse(bad.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.new[0].rule, 'scope');
  assert.equal(out.new[0].file, 'src/b.js');
});

test('--accept with a reason freezes current violations; without a reason exits 2', () => {
  const root = fixture();
  writeFileSync(join(root, 'src/b.js'), "await q('SELECT * FROM jobs WHERE id = ?', a);");
  assert.equal(gates(root, '--accept').status, 2);
  assert.equal(gates(root, '--accept', 'known legacy read').status, 0);
  const after = gates(root);
  assert.equal(after.status, 0, after.stdout);
  assert.equal(JSON.parse(after.stdout).baseline, 1);
});

test('output stays under 2 KB with 30 violations', () => {
  const root = fixture();
  writeFileSync(join(root, 'src/b.js'), Array.from({ length: 30 }, (_, i) => `await q('SELECT ${i} FROM jobs WHERE id = ?', a);`).join('\n'));
  const r = gates(root);
  assert.equal(r.status, 1);
  assert.ok(Buffer.byteLength(r.stdout) <= 2048, `bytes ${Buffer.byteLength(r.stdout)}`);
  assert.equal(JSON.parse(r.stdout).total, 30);
});

test('--stop-hook blocks once on a new violation, stays quiet when clean, never blocks on re-entry', () => {
  const root = fixture();
  const hook = (input) => spawnSync(process.execPath, ['scripts/gates.mjs', '--root', root, '--stop-hook', '--all-files'], { encoding: 'utf8', input: JSON.stringify(input) });
  const clean = hook({ stop_hook_active: false });
  assert.equal(clean.status, 0);
  assert.equal(clean.stdout.trim(), '');
  writeFileSync(join(root, 'src/b.js'), "await q('SELECT * FROM jobs WHERE id = ?', a);");
  const block = hook({ stop_hook_active: false });
  assert.equal(block.status, 0);
  const out = JSON.parse(block.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /src\/b\.js:1/);
  assert.match(out.reason, /fix:/);
  const again = hook({ stop_hook_active: true });
  assert.equal(again.status, 0);
  assert.equal(again.stdout.trim(), '');
  assert.match(again.stderr, /src\/b\.js/);
});

test('--stop-hook fails closed outside git: checks every file and still blocks', () => {
  const root = fixture();
  writeFileSync(join(root, 'src/b.js'), "await q('SELECT * FROM jobs WHERE id = ?', a);");
  const r = spawnSync(process.execPath, ['scripts/gates.mjs', '--root', root, '--stop-hook'], { encoding: 'utf8', input: '{}' });
  assert.equal(JSON.parse(r.stdout).decision, 'block');
  assert.match(r.stderr, /could not diff against origin\/main/);
});
