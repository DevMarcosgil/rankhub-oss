// test/exit-test.db.test.js - G-19 exit test: the account export must come back. A fixture workspace is
// exported with buildZip, the ZIP is restored into a freshly migrated SCRATCH database (never the
// source, never production), and the restored workspace must match the export manifest table by
// table: row counts and the per-table CSV checksum recorded in manifest.json at build time.
// MUST-FAIL fixtures: a NULL in a numeric column must stay NULL, a formula-guarded text cell must
// lose its guard apostrophe, a second restore into the same target must be refused.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mysql from 'mysql2/promise';
import { dbAvailable, resetTables } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-exit-test-'));
process.env.FILE_STORAGE_DIR = STORE;
process.env.GEOCODE_ENABLED = '0';
const ok = await dbAvailable();
const SOURCE_URL = process.env.TEST_DATABASE_URL;
const scratchUrl = new URL(SOURCE_URL);
const SCRATCH_DB = `${scratchUrl.pathname.replace(/^\//, '')}_scratch`;
scratchUrl.pathname = `/${SCRATCH_DB}`;
const SCRATCH_URL = scratchUrl.toString();
const adminCfg = { host: scratchUrl.hostname, port: Number(scratchUrl.port || 3306), user: decodeURIComponent(scratchUrl.username), password: decodeURIComponent(scratchUrl.password) };

const { config } = await import('../src/config.js');
const { q, one, closePool, migrate } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { verifyPassword } = await import('../src/auth.js');
const X = await import('../src/account-export.js');
const R = await import('../src/workspace-restore.js');
const { zipEntries } = await import('../src/util/zip.js');

const TEST_MS = 900_000;
let scratchPool;
let fixture;

async function migrateScratch() {
  const admin = await mysql.createConnection(adminCfg);
  try { await admin.query(`CREATE DATABASE IF NOT EXISTS \`${SCRATCH_DB}\` CHARACTER SET utf8mb4`); } finally { await admin.end().catch(() => admin.destroy()); }
  const prev = process.env.DATABASE_URL;
  process.env.DATABASE_URL = SCRATCH_URL; config.databaseUrl = SCRATCH_URL;
  await closePool().catch(() => {});
  try { await migrate(); } finally {
    await closePool().catch(() => {});
    process.env.DATABASE_URL = prev; config.databaseUrl = prev;
  }
}

async function seed() {
  const a = await createWorkspaceWithOwner({ email: 'owner@exit.test', password: 'longenough123', workspaceName: 'Exit Fixture' });
  const b = await createWorkspaceWithOwner({ email: 'other@exit.test', password: 'longenough123', workspaceName: 'Other Fixture' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Exit Brand', 'exit.example']);
  const pid = Number(p.insertId);
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [a.workspaceId, pid, 'Alice Exit', 'alice@exit.test']);
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, company_id, lat, archived_at) VALUES (?,?,?,?,NULL,?,?)',
    [a.workspaceId, pid, '=SUM(1,2)', null, '38.123456', '2026-03-04 05:06:07']);
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [b.workspaceId, pid, 'Bea Other', 'bea@other.test']);
  await q('INSERT INTO keywords (project_id, keyword, volume, cpc, tags) VALUES (?,?,NULL,?,?)', [pid, 'exit roof repair', '1.25', 'a,b "quoted"']);
  await q('INSERT INTO keywords (project_id, keyword, volume) VALUES (?,?,?)', [pid, 'exit gutter', 500]);
  return { a, b, pid };
}

const scratchOne = async (sql, params = []) => (await scratchPool.query(sql, params))[0][0] || null;
const scratchAll = async (sql, params = []) => (await scratchPool.query(sql, params))[0];

before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  await migrateScratch();
  scratchPool = mysql.createPool({ ...adminCfg, database: SCRATCH_DB, timezone: 'Z', connectionLimit: 4, supportBigNumbers: true });
  fixture = await seed();
}, { timeout: TEST_MS });

after(async () => {
  await scratchPool?.end().catch(() => {});
  const admin = await mysql.createConnection(adminCfg);
  try { await admin.query(`DROP DATABASE IF EXISTS \`${SCRATCH_DB}\``); } finally { await admin.end().catch(() => admin.destroy()); }
  await closePool().catch(() => {});
  fs.rmSync(STORE, { recursive: true, force: true });
});

test('export -> restore into scratch reproduces the workspace (rows, checksums, content)', { timeout: TEST_MS }, async () => {
  const zipPath = path.join(STORE, 'exit.zip');
  const built = await X.buildZip(fixture.a.workspaceId, zipPath);
  assert.ok(built.bytes > 0);
  const entries = Object.fromEntries(zipEntries(fs.readFileSync(zipPath)).map((e) => [e.name, e.data.toString('utf8')]));
  assert.ok(entries['workspace.md'], 'the export carries a Markdown index');
  assert.match(entries['workspace.md'], /Exit Fixture/);
  const manifest = JSON.parse(entries['manifest.json']);
  const contactsEntry = manifest.tables.find((t) => t.table === 'crm_contacts');
  assert.ok(contactsEntry.csv_sha256, 'the manifest records a per-table CSV checksum');
  assert.equal(contactsEntry.rows, 2);

  const report = await R.restoreWorkspaceExport({ path: zipPath, target: scratchPool });
  assert.equal(report.workspaceId, fixture.a.workspaceId);
  assert.equal(report.ok, true, JSON.stringify(report.tables.filter((t) => !t.ok), null, 2));
  for (const t of report.tables) {
    assert.equal(t.rows, t.expectedRows, `${t.table} row count`);
    if (t.checksumOk !== null) assert.equal(t.checksumOk, true, `${t.table} checksum`);
  }

  const ws = await scratchOne('SELECT name FROM workspaces WHERE id=?', [fixture.a.workspaceId]);
  assert.equal(ws.name, 'Exit Fixture');
  const contacts = await scratchAll('SELECT name, email, company_id, lat, archived_at FROM crm_contacts WHERE workspace_id=? ORDER BY id', [fixture.a.workspaceId]);
  assert.equal(contacts.length, 2, 'only the fixture workspace contacts were restored');
  assert.equal(contacts[0].name, 'Alice Exit');
  assert.equal(contacts[1].name, '=SUM(1,2)', 'the formula guard apostrophe is not part of the restored value');
  assert.equal(contacts[1].email, null, 'a NULL in a nullable text column stays NULL (an empty cell in a nullable column reads back as NULL)');
  assert.equal(contacts[1].company_id, null, 'a NULL in a numeric column stays NULL');
  assert.equal(String(contacts[1].lat), '38.123456');
  assert.equal(new Date(contacts[1].archived_at).toISOString(), '2026-03-04T05:06:07.000Z');
  const kws = await scratchAll('SELECT keyword, volume, cpc, tags FROM keywords WHERE project_id=? ORDER BY id', [fixture.pid]);
  assert.equal(kws.length, 2);
  assert.equal(kws[0].volume, null, 'NULL volume stays NULL');
  assert.equal(Number(kws[0].cpc), 1.25);
  assert.equal(kws[0].tags, 'a,b "quoted"', 'quoted CSV content round-trips');
  assert.equal(Number(kws[1].volume), 500);

  const owner = await scratchOne('SELECT email, password_hash FROM users WHERE id=?', [fixture.a.userId]);
  assert.equal(owner.email, 'owner@exit.test');
  assert.equal(owner.password_hash, R.RESTORED_PASSWORD_HASH, 'credentials never leave in an export: the restored owner is locked until a password reset');
  assert.equal(verifyPassword('longenough123', owner.password_hash), false, 'the placeholder hash authenticates nothing');
  const other = await scratchOne('SELECT id FROM workspaces WHERE id=?', [fixture.b.workspaceId]);
  assert.equal(other, null, 'the other workspace is not in the scratch database');
});

test('a second restore into a target that already holds the workspace is refused', { timeout: TEST_MS }, async () => {
  const zipPath = path.join(STORE, 'exit.zip');
  await assert.rejects(() => R.restoreWorkspaceExport({ path: zipPath, target: scratchPool }), /already holds workspace/);
});
