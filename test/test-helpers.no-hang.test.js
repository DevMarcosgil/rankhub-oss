// test/test-helpers.no-hang.test.js — a test file must exit after its last test even when the test database cannot
// be prepared. test/helpers.js ensureTestDb used to leave its admin connection open when CREATE DATABASE failed; the
// open socket kept the process alive, so `node --test` never finished and the file held the shared test lock.
// A child process runs dbAvailable() against an invalid database name (65 characters, over the 64 limit) on the
// same server and must print ok=false and exit on its own, without --test-force-exit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const base = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
const helpers = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers.js')).href;

test('dbAvailable() on a database that cannot be created returns false and lets the process exit', async () => {
  const u = new URL(base); u.pathname = `/${'x'.repeat(65)}`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `const h = await import(${JSON.stringify(helpers)}); console.log('ok=' + await h.dbAvailable());`], {
    env: { ...process.env, TEST_DATABASE_URL: u.href }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', () => {});
  const t0 = Date.now();
  const code = await new Promise((resolve) => {
    const kill = setTimeout(() => { child.kill(); resolve('hung'); }, 30000);
    child.on('exit', (c) => { clearTimeout(kill); resolve(c); });
  });
  assert.match(out, /ok=false/, `dbAvailable reported failure (${out.trim()})`);
  assert.equal(code, 0, `the process exited on its own (${code} after ${Date.now() - t0} ms)`);
});
