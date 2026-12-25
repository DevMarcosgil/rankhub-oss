#!/usr/bin/env node
// Repeatable CLI runner for the 3-layer RankHub stress suite against an isolated DB.
// Usage:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_stress_gemini \
//     node scripts/stress-walk.mjs
import { spawnSync } from 'node:child_process';

const dbUrl = process.env.TEST_DATABASE_URL;
if (!dbUrl || !/rankhub_test|rankhub_stress/i.test(dbUrl)) {
  console.error('Refusing to run: set TEST_DATABASE_URL to an isolated rankhub_test_* or rankhub_stress_* database.');
  process.exit(2);
}

const started = Date.now();
const res = spawnSync(process.execPath, ['--test', 'test/stress.all-features.db.test.js'], {
  env: { ...process.env, TEST_DATABASE_URL: dbUrl },
  stdio: 'inherit',
});
const elapsedMs = Date.now() - started;
console.log(JSON.stringify({ ok: res.status === 0, exit_code: res.status ?? 1, elapsed_ms: elapsedMs, db: dbUrl.replace(/:[^:@]+@/, ':***@') }));
process.exit(res.status ?? 1);
