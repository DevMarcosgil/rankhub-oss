// scripts/exit-test.mjs - the G-19 exit test as a command: export one workspace from a source
// database, restore the ZIP into a freshly created, freshly migrated SCRATCH database, and print
// the verification report as JSON (exit 0 only when every table matches). This is the scheduled
// restore proof: run it from cron against the hosted database as SOURCE and a scratch database on
// the same server as SCRATCH, and alert on a non-zero exit.
//
//   EXIT_TEST_WORKSPACE_ID=2 \
//   SOURCE_DATABASE_URL=mysql://user:pass@host/rankhub \
//   SCRATCH_DATABASE_URL=mysql://user:pass@host/rankhub_exit_scratch \
//   node scripts/exit-test.mjs [--drop]
//
// Safety: the scratch database name must contain scratch, exit or test, and must differ from the
// source database; the script refuses anything else. The scratch database is dropped only with
// --drop. The source is only ever read (one export build).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

const root = path.dirname(fileURLToPath(import.meta.url));
const workspaceId = Number(process.env.EXIT_TEST_WORKSPACE_ID || process.argv[2]);
const sourceUrl = process.env.SOURCE_DATABASE_URL || process.env.DATABASE_URL || '';
const scratchUrl = process.env.SCRATCH_DATABASE_URL || '';
const drop = process.argv.includes('--drop');
const fail = (msg) => { console.log(JSON.stringify({ pass: false, error: msg })); process.exit(2); };

if (!Number.isInteger(workspaceId) || workspaceId < 1) fail('EXIT_TEST_WORKSPACE_ID (or the first argument) must be a workspace id');
if (!sourceUrl) fail('SOURCE_DATABASE_URL is not set');
if (!scratchUrl) fail('SCRATCH_DATABASE_URL is not set');
const src = new URL(sourceUrl); const scr = new URL(scratchUrl);
const srcDb = src.pathname.replace(/^\//, ''); const scrDb = scr.pathname.replace(/^\//, '');
if (!scrDb || scrDb === srcDb) fail('the scratch database must differ from the source database');
if (!/(scratch|exit|test)/i.test(scrDb)) fail(`refusing scratch database "${scrDb}": the name must contain scratch, exit or test`);

const adminCfg = (u) => ({ host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) });
const admin = await mysql.createConnection(adminCfg(scr));
try { await admin.query(`CREATE DATABASE IF NOT EXISTS \`${scrDb}\` CHARACTER SET utf8mb4`); } finally { await admin.end().catch(() => admin.destroy()); }

// The app's own migration runner, in a child process pointed at the scratch database.
execFileSync(process.execPath, [path.join(root, 'migrate.js')], { env: { ...process.env, DATABASE_URL: scratchUrl }, stdio: ['ignore', 'ignore', 'inherit'] });

// Build the export from the source. src/db.js binds its pool to DATABASE_URL at import, so the
// environment is set before the import, exactly like the test helpers do.
process.env.DATABASE_URL = sourceUrl;
const { buildZip } = await import('../src/account-export.js');
const { closePool } = await import('../src/db.js');
const { restoreWorkspaceExport } = await import('../src/workspace-restore.js');
const zipPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rh-exit-test-')), `export-${workspaceId}.zip`);
let report;
try {
  await buildZip(workspaceId, zipPath);
  const target = mysql.createPool({ ...adminCfg(scr), database: scrDb, timezone: 'Z', connectionLimit: 4, supportBigNumbers: true });
  try { report = await restoreWorkspaceExport({ path: zipPath, target }); }
  finally { await target.end().catch(() => {}); }
} finally {
  await closePool().catch(() => {});
  fs.rmSync(path.dirname(zipPath), { recursive: true, force: true });
  if (drop) {
    const a = await mysql.createConnection(adminCfg(scr));
    try { await a.query(`DROP DATABASE IF EXISTS \`${scrDb}\``); } finally { await a.end().catch(() => a.destroy()); }
  }
}
console.log(JSON.stringify({ pass: report.ok, workspaceId: report.workspaceId, scratch_database: scrDb, dropped: drop, tables: report.tables }, null, 2));
process.exit(report.ok ? 0 : 1);
