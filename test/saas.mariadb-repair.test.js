// The 2026-10-02 production incident, replayed. Live (MariaDB) ran main 5830fae: 040_saas_accounts and
// 041_saas_billing completed, then the first 042_saas_runtime.sql failed on its first statement (MariaDB refuses
// the CASE expression in GENERATED ALWAYS AS) and every later boot refused with "Incomplete migration 042".
// Production went back to 93a4e24 with that database. This test builds the same database (93a4e24's schema +
// production-like data + 040 + 041_saas_billing recorded complete + the first 042 attempted and left "failed"),
// then boots the current migrate(): 042 must resume, 043..053 apply, nothing is lost, the owner logs in,
// /healthz is ok and job dedupe still holds. On MySQL 8 the first 042 statement succeeds, so the replay stops
// after it instead (a crash mid-file), which also proves 053 turns the generated column into a plain one.
// Uses its own databases (<test db>_repair, <test db>_refuse), dropped and recreated each run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

const base = new URL(process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test');
const rootName = base.pathname.replace(/^\//, '');
const dbName = `${rootName}_repair`;
base.pathname = `/${dbName}`;
process.env.TEST_DATABASE_URL = base.toString();

const { createBrowser } = await import('./helpers.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS = path.join(ROOT, 'migrations');
const OLD_042 = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', '042_saas_runtime.orig.sql'), 'utf8');

// Exactly the migrations in 93a4e24 (the commit production runs now, healthz migrations 27 after the incident).
const AT_93A4E24 = (f) => /^0[0-3]\d_/.test(f) || ['041_local_volume.sql', '046_api_v1.sql', '050_backlink_engine.sql'].includes(f);
const RAN_ON_INCIDENT_BOOT = ['040_saas_accounts.sql', '041_saas_billing.sql'];
const all = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();

function splitStatements(sql) {
  return sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
}
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

let admin;
let available = true;
try {
  admin = await mysql.createConnection({ host: base.hostname, port: Number(base.port || 3306), user: decodeURIComponent(base.username), password: decodeURIComponent(base.password) });
} catch (e) {
  available = false;
  console.error('TEST DB UNAVAILABLE:', e.message);
}

async function applyLikeOldRunner(f, sql = fs.readFileSync(path.join(MIGRATIONS, f), 'utf8')) {
  for (const stmt of splitStatements(sql)) {
    try { await admin.query(stmt); } catch (e) { if (e.code !== 'ER_DUP_FIELDNAME' && e.code !== 'ER_DUP_KEYNAME') throw new Error(`${f}: ${e.message}`); }
  }
}

test('live incident replay: partial 042 on the 93a4e24 database resumes on boot, nothing lost, owner logs in', { skip: !available && 'no test DB' }, async () => {
  await admin.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
  await admin.query(`CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4`);
  await admin.query(`USE \`${dbName}\``);
  const [[{ v: serverVersion }]] = await admin.query('SELECT VERSION() AS v');
  const mariadb = /mariadb/i.test(serverVersion);

  // 1. Production schema at 93a4e24, built by that commit's runner (no schema_migration_runs yet).
  await admin.query('CREATE TABLE schema_migrations (name VARCHAR(191) PRIMARY KEY, applied_at DATETIME DEFAULT CURRENT_TIMESTAMP)');
  const live = all().filter(AT_93A4E24);
  assert.equal(live.length, 25, '93a4e24 ships 25 migration files');
  for (const f of live) {
    await applyLikeOldRunner(f);
    await admin.query('INSERT INTO schema_migrations (name) VALUES (?)', [f]);
  }

  // 2. Production-like seed: one internal workspace, owner + member, 3 projects with keywords, jobs (one of them
  // queued with a dedupe key in its payload), a plaintext Google connector with per-project picks, two API keys.
  const { hashPassword, signSession } = await import('../src/auth.js');
  const password = 'owner password 2026';
  const [ws] = await admin.query('INSERT INTO workspaces (name, slug, plan) VALUES ("Workspace Owner", "marcos", "internal")');
  const wid = ws.insertId;
  const [own] = await admin.query('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?, "owner@example.com", ?, "Owner", "owner")', [wid, hashPassword(password)]);
  await admin.query('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?, "member@example.com", ?, "Member", "member")', [wid, hashPassword('member password 2026')]);
  const projectIds = [];
  for (const d of ['acmeproperty.example', 'acmeroofing.example', 'acmerepair.example']) {
    const [p] = await admin.query('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, ?, ?, 1017818)', [wid, d, d]);
    projectIds.push(p.insertId);
    for (const kw of ['roof repair', 'homes for sale', 'gutter repair']) await admin.query('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, ?, 1017818, "desktop")', [p.insertId, `${kw} ${d}`]);
  }
  await admin.query('INSERT INTO jobs (workspace_id, type, payload, state) VALUES (?, "rank_check", ?, "done"), (?, "site_audit", ?, "queued"), (?, "repair_probe", ?, "queued")',
    [wid, JSON.stringify({ projectId: projectIds[0] }), wid, JSON.stringify({ projectId: projectIds[1] }), wid, JSON.stringify({ key: 'probe' })]);
  const googleConfig = { refresh_token: 'plain-refresh', propertyId: 'properties/1', targets: { [projectIds[0]]: { propertyId: 'properties/111', siteUrl: 'sc-domain:acmeproperty.example' }, [projectIds[1]]: { propertyId: 'properties/222', siteUrl: 'sc-domain:acmeroofing.example' } } };
  await admin.query('INSERT INTO connectors (workspace_id, kind, config, status) VALUES (?, "google", ?, "connected")', [wid, JSON.stringify(googleConfig)]);
  const legacyRaw = 'rh_' + crypto.randomBytes(24).toString('base64url');
  const apiRaw = 'rh_' + crypto.randomBytes(24).toString('base64url');
  await admin.query('INSERT INTO api_keys (workspace_id, name, prefix, key_hash) VALUES (?, "legacy", ?, ?)', [wid, legacyRaw.slice(0, 10), sha256(legacyRaw)]);
  await admin.query('INSERT INTO api_keys (workspace_id, created_by, name, prefix, key_hash) VALUES (?, ?, "claude code", ?, ?)', [wid, own.insertId, apiRaw.slice(0, 10), sha256(apiRaw)]);
  const oldCookie = `rh_session=${signSession({ uid: own.insertId, wid, exp: Date.now() + 86400000 })}`;

  // 3. The incident boot (5830fae's runner): 040 + 041_saas_billing complete, then the first 042 fails.
  await admin.query('CREATE TABLE IF NOT EXISTS schema_migration_runs (name VARCHAR(191) PRIMARY KEY, checksum CHAR(64) NOT NULL, state VARCHAR(16) NOT NULL, started_at DATETIME DEFAULT CURRENT_TIMESTAMP, finished_at DATETIME NULL)');
  for (const f of RAN_ON_INCIDENT_BOOT) {
    const sql = fs.readFileSync(path.join(MIGRATIONS, f), 'utf8');
    await admin.query('INSERT INTO schema_migration_runs (name, checksum, state) VALUES (?, ?, "running")', [f, sha256(sql)]);
    await applyLikeOldRunner(f, sql);
    await admin.query('INSERT INTO schema_migrations (name) VALUES (?)', [f]);
    await admin.query('UPDATE schema_migration_runs SET state = "complete", finished_at = NOW() WHERE name = ?', [f]);
  }
  await admin.query('INSERT INTO schema_migration_runs (name, checksum, state) VALUES ("042_saas_runtime.sql", ?, "running")', [sha256(OLD_042)]);
  const [first] = splitStatements(OLD_042);
  let incident = null;
  try { await admin.query(first); } catch (e) { incident = e; }
  if (mariadb) assert.match(String(incident?.message), /cannot be used in the GENERATED ALWAYS AS clause of `active_dedupe_key`/, 'the live error, reproduced');
  await admin.query('UPDATE schema_migration_runs SET state = "failed" WHERE name = "042_saas_runtime.sql"');

  const counts = async () => {
    const out = {};
    for (const t of ['workspaces', 'users', 'projects', 'keywords', 'jobs', 'connectors', 'api_keys', 'project_markets']) out[t] = Number((await admin.query(`SELECT COUNT(*) AS n FROM \`${t}\``))[0][0].n);
    return out;
  };
  const before = await counts();
  assert.equal(Number((await admin.query('SELECT COUNT(*) AS n FROM schema_migrations'))[0][0].n), 27, 'live healthz showed migrations 27');

  // 4. The first boot of the fixed build, as server.js runs it.
  process.env.CONNECTOR_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
  const { migrate, q, one, closePool } = await import('../src/db.js');
  const result = await migrate();
  assert.deepEqual(result.resumed, ['042_saas_runtime.sql']);
  const expected = all().filter((f) => !AT_93A4E24(f) && !RAN_ON_INCIDENT_BOOT.includes(f));
  assert.deepEqual(result.applied, expected, '042 (resumed) then 043..053, in order');
  assert.ok(expected.includes('053_jobs_dedupe_plain.sql'));
  const runs = await q('SELECT name, state, checksum FROM schema_migration_runs ORDER BY name');
  assert.ok(runs.every((r) => r.state === 'complete'), 'every recorded run is complete');
  assert.equal(runs.find((r) => r.name === '042_saas_runtime.sql').checksum, sha256(fs.readFileSync(path.join(MIGRATIONS, '042_saas_runtime.sql'), 'utf8')), 'the repaired file is now the record');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM schema_migrations')).n), all().length);
  const { sealLegacyConnections } = await import('../src/seal-connections.js');
  assert.deepEqual(await sealLegacyConnections({ apply: true }), { apply: true, connectionsRequiringMigration: 1, encryptedConnectionsVerified: 0 });
  const second = await migrate();
  assert.deepEqual([second.applied, second.resumed], [[], []], 'a second boot applies nothing');

  // 5. Schema: 042's columns, plain (never generated) active_dedupe_key, unique index, heartbeat table.
  const cols = await q('SELECT COLUMN_NAME AS c, EXTRA AS extra, GENERATION_EXPRESSION AS g FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = "jobs"', [dbName]);
  for (const c of ['dedupe_key', 'active_dedupe_key', 'lease_token', 'lease_expires_at', 'failures']) assert.ok(cols.some((r) => r.c === c), `jobs.${c}`);
  const active = cols.find((r) => r.c === 'active_dedupe_key');
  assert.ok(!/GENERATED|VIRTUAL|STORED|PERSISTENT/i.test(String(active.extra || '')) && !active.g, 'active_dedupe_key is a plain column');
  const idx = await q('SELECT INDEX_NAME AS i, NON_UNIQUE AS nu FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = "jobs" AND INDEX_NAME IN ("uq_jobs_active_dedupe", "idx_jobs_lease")', [dbName]);
  assert.ok(idx.some((r) => r.i === 'uq_jobs_active_dedupe' && Number(r.nu) === 0), 'unique active-dedupe index');
  assert.ok(idx.some((r) => r.i === 'idx_jobs_lease'));
  assert.ok(await one('SELECT 1 AS ok FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = "runtime_heartbeats"', [dbName]));

  // 6. Nothing lost.
  assert.deepEqual(await counts(), before);
  const owner = await one('SELECT * FROM users WHERE email = "owner@example.com"');
  assert.equal(owner.role, 'owner');
  assert.ok(owner.email_verified_at, 'existing users count as verified');
  const targets = await q('SELECT project_id, property_id FROM google_project_targets ORDER BY project_id');
  assert.deepEqual(targets.map((t) => [t.project_id, t.property_id]), [[projectIds[0], 'properties/111'], [projectIds[1], 'properties/222']]);
  const scopesOf = (k) => (k.scopes == null ? null : typeof k.scopes === 'string' ? JSON.parse(k.scopes) : k.scopes);
  const keys = await q('SELECT scopes FROM api_keys ORDER BY id');
  assert.equal(scopesOf(keys[0]), null);
  assert.deepEqual(scopesOf(keys[1]), ['read', 'run', 'write', 'publish']);

  // 7. Dedupe semantics on the repaired column: a pre-migration queued job still dedupes by payload key, one
  // active row per key, and a finished job releases its key.
  const { enqueue, registerJob, tick } = await import('../src/jobs.js');
  const preId = Number((await one('SELECT id FROM jobs WHERE type = "repair_probe"')).id);
  assert.equal(await enqueue('repair_probe', { key: 'probe' }, { workspaceId: wid, dedupe: true }), preId, 'pre-migration row matched by payload key');
  const ids = await Promise.all(Array.from({ length: 6 }, () => enqueue('repair_new', { key: 'k' }, { workspaceId: wid, dedupe: true })));
  assert.equal(new Set(ids).size, 1, 'concurrent enqueues collapse to one job');
  const row = await one('SELECT dedupe_key, active_dedupe_key FROM jobs WHERE id = ?', [ids[0]]);
  assert.ok(row.dedupe_key && row.active_dedupe_key === row.dedupe_key, 'active key set on enqueue');
  await assert.rejects(q('INSERT INTO jobs (workspace_id, type, payload, active_dedupe_key) VALUES (?, "repair_new", "{}", ?)', [wid, row.dedupe_key]), { code: 'ER_DUP_ENTRY' }, 'the unique index is the backstop');
  registerJob('repair_new', async () => ({ done: true }));
  await tick({ budgetMs: 5000 });
  assert.equal((await one('SELECT state, active_dedupe_key FROM jobs WHERE id = ?', [ids[0]])).active_dedupe_key, null, 'done releases the key');
  const again = await enqueue('repair_new', { key: 'k' }, { workspaceId: wid, dedupe: true });
  assert.notEqual(again, ids[0], 'the same work can be queued again after it finished');

  // 8. The owner logs in, an old cookie still works, keys behave, /healthz is ok and names the engine.
  const { buildApp } = await import('../src/app.js');
  const app = await buildApp({ logger: false });
  try {
    const browser = createBrowser(app);
    const login = await browser.post('/login', { email: 'owner@example.com', password });
    assert.equal(login.statusCode, 302);
    assert.notEqual(login.headers.location, '/login');
    assert.equal((await browser.get('/overview')).statusCode, 200);
    assert.equal((await app.inject({ url: '/overview', headers: { cookie: oldCookie } })).statusCode, 200, 'pre-upgrade session cookie stays valid');
    const me = await app.inject({ url: '/api/v1/me', headers: { authorization: `Bearer ${apiRaw}` } });
    assert.equal(me.statusCode, 200);
    assert.equal((await app.inject({ url: '/api/v1/projects', headers: { authorization: `Bearer ${legacyRaw}` } })).json().count, 3);
    const health = await app.inject({ url: '/healthz' });
    assert.equal(health.statusCode, 200);
    const h = health.json();
    assert.equal(h.ok, true);
    assert.equal(h.db, true);
    assert.equal(h.migrations, all().length);
    assert.equal(h.dbVersion, serverVersion, '/healthz shows the database server version');
  } finally {
    await app.close();
    await closePool();
  }
});

test('runner still refuses an incomplete non-resumable migration and a changed completed one', { skip: !available && 'no test DB' }, async () => {
  const refuseDb = `${rootName}_refuse`;
  await admin.query(`DROP DATABASE IF EXISTS \`${refuseDb}\``);
  await admin.query(`CREATE DATABASE \`${refuseDb}\` CHARACTER SET utf8mb4`);
  const url = new URL(base.toString());
  url.pathname = `/${refuseDb}`;
  process.env.DATABASE_URL = url.toString();
  const { config } = await import('../src/config.js');
  const previousUrl = config.databaseUrl;
  config.databaseUrl = url.toString();
  const { migrate, q, closePool } = await import('../src/db.js');
  await closePool();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-migr-'));
  try {
    fs.writeFileSync(path.join(dir, '001_a.sql'), 'CREATE TABLE IF NOT EXISTS t_a (id INT PRIMARY KEY);\n');
    fs.writeFileSync(path.join(dir, '002_b.sql'), '-- plain, not resumable\nCREATE TABLE IF NOT EXISTS t_b (id INT PRIMARY KEY);\n');
    assert.deepEqual((await migrate(dir)).applied, ['001_a.sql', '002_b.sql']);
    // A crash inside 003 (non-resumable) must stop the boot.
    fs.writeFileSync(path.join(dir, '003_c.sql'), 'CREATE TABLE IF NOT EXISTS t_c (id INT PRIMARY KEY);\n');
    await q('INSERT INTO schema_migration_runs (name, checksum, state) VALUES ("003_c.sql", ?, "running")', [sha256('CREATE TABLE IF NOT EXISTS t_c (id INT PRIMARY KEY);\n')]);
    await assert.rejects(migrate(dir), /Incomplete migration 003_c\.sql/);
    // The same crash inside a resumable file is replayed.
    fs.writeFileSync(path.join(dir, '003_c.sql'), '-- resumable\nCREATE TABLE IF NOT EXISTS t_c (id INT PRIMARY KEY);\nALTER TABLE t_c ADD COLUMN v INT NULL;\n');
    await q('ALTER TABLE t_a ADD COLUMN probe INT NULL');
    assert.deepEqual(await migrate(dir), { applied: ['003_c.sql'], resumed: ['003_c.sql'], warnings: [], total: 3 });
    // Editing a completed migration is refused, resumable or not; a CRLF checkout of the same file is not an edit.
    fs.writeFileSync(path.join(dir, '002_b.sql'), '-- plain, not resumable\r\nCREATE TABLE IF NOT EXISTS t_b (id INT PRIMARY KEY);\r\n');
    assert.deepEqual((await migrate(dir)).applied, []);
    fs.writeFileSync(path.join(dir, '003_c.sql'), '-- resumable\nCREATE TABLE IF NOT EXISTS t_c (id INT PRIMARY KEY, w INT);\n');
    await assert.rejects(migrate(dir), /Migration changed after execution: 003_c\.sql/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await closePool();
    config.databaseUrl = previousUrl;
    await admin.query(`DROP DATABASE IF EXISTS \`${refuseDb}\``);
    await admin.end();
  }
});

test('SKIP LOCKED only where the server has it (MySQL 8.0.1+, MariaDB 10.6+)', async () => {
  const { skipLockedFor } = await import('../src/db.js');
  for (const [v, want] of [['10.11.19-MariaDB', true], ['10.6.0-MariaDB-log', true], ['10.5.23-MariaDB', false], ['10.4.32-MariaDB-cll-lve', false], ['11.4.2-MariaDB', true],
    ['8.0.40', true], ['8.0.0-dmr', false], ['8.4.9', true], ['5.7.44-log', false], ['', false], [null, false]]) {
    assert.equal(skipLockedFor(v), want, String(v));
  }
});
