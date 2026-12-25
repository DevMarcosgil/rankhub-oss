// MySQL/MariaDB pool + tiny migration runner. migrations/*.sql run in name order,
// each once, tracked in schema_migrations (+ schema_migration_runs for checksums and crash state).
import fs from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';
import crypto from 'node:crypto';
import { config } from './config.js';
import { matchesCampaignSchema } from './migration-compat.js';

let pool = null;

export function parseDatabaseUrl(url) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ''),
  };
}

export function getPool() {
  if (pool) return pool;
  if (!config.databaseUrl) throw new Error('DATABASE_URL is not set');
  pool = mysql.createPool({
    ...parseDatabaseUrl(config.databaseUrl),
    waitForConnections: true,
    connectionLimit: 6,
    namedPlaceholders: false,
    charset: 'utf8mb4',
    timezone: 'Z',
    dateStrings: false,
    supportBigNumbers: true,
  });
  // DATETIME values are read and written as UTC (timezone 'Z' above), so NOW()/CURRENT_TIMESTAMP defaults must be UTC
  // too. Pin every session to UTC instead of trusting the server's time zone: on a server running local time a job made
  // at 00:30 ET was stored as 00:30 "UTC" and showed up on the previous ET day. Commands queue per connection, so this
  // runs before any query handed out on the connection.
  // Callback form: a query with no callback emits 'error' on the command if SET fails, and nothing is
  // listening. That leaves the socket mid-command, so the next query on the connection never settles
  // (the pool then waits forever, including pool.end()). Commands still queue, so SET runs before the
  // query the pool hands out on this new connection.
  pool.on('connection', (conn) => {
    conn.query("SET time_zone = '+00:00'", (err) => {
      if (!err) return;
      const message = String(err.message || err).replace(/mysql:\/\/\S+/gi, '[redacted]').slice(0, 200);
      console.error('db: could not set session time_zone:', message);
    });
  });
  return pool;
}

export async function q(sql, params = []) {
  const [rows] = await getPool().query(sql, params);
  return rows;
}

export async function one(sql, params = []) {
  const rows = await q(sql, params);
  return rows[0] || null;
}

// MySQL locks belong to one connection, not the pool. Always release that same
// connection. Names include the database so staging and production cannot clash.
export async function withAdvisoryLock(name, fn, { waitSeconds = 30 } = {}) {
  const db = parseDatabaseUrl(config.databaseUrl).database;
  const key = `rh:${crypto.createHash('sha256').update(`${db}:${name}`).digest('hex').slice(0, 60)}`;
  const connection = await getPool().getConnection();
  let held = false;
  try {
    const [rows] = await connection.query('SELECT GET_LOCK(?, ?) AS held', [key, waitSeconds]);
    held = Number(rows[0].held) === 1;
    if (!held) return { acquired: false };
    return { acquired: true, value: await fn(connection) };
  } finally {
    let destroyed = false;
    try { if (held) await connection.query('SELECT RELEASE_LOCK(?)', [key]); }
    catch (error) {
      // Never return a connection with an uncertain lock back into the pool.
      // Closing the connection also releases all of its server-side locks.
      destroyed = true;
      connection.destroy();
      throw error;
    } finally { if (!destroyed) connection.release(); }
  }
}

// Splits a .sql file on ';' at line ends (no stored procedures in this app).
function splitStatements(sql) {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);
}

// A migration whose header (the comment lines before the first statement) contains a line `-- resumable` is
// written so that replaying it from the top is safe: CREATE TABLE IF NOT EXISTS, one ADD COLUMN / ADD INDEX per
// statement (the runner skips an existing column or index), and data statements that are idempotent. Only those
// may be re-run after a crash or a failed statement left them incomplete; every other migration still refuses.
//
// Files that already ran on MySQL 8 dev/test databases cannot gain the header without changing their checksum, so
// the ones reviewed as replay-safe are listed here instead: every statement is CREATE TABLE IF NOT EXISTS, an
// atomic ALTER/CREATE INDEX the runner skips when already applied, INSERT IGNORE, an upsert, or an UPDATE guarded
// by its own WHERE (2026-10-02 review, MariaDB repair).
const REVIEWED_RESUMABLE = new Set([
  '043_saas_product.sql', '044_saas_external_actions.sql', '045_google_targets_merge.sql',
  '047_api_key_scopes.sql', '051_crm.sql', '052_crm_ghl.sql',
  // 2026-10-05 review: 110 = two ADD COLUMNs (skipped when present) + an UPDATE guarded by its WHERE that only moves
  // internal-plan users to advanced; 111 = one CREATE TABLE IF NOT EXISTS. Both replay safely after a crash on a fresh
  // install; listed here because the applied files cannot change (checksums).
  '110_ui_mode_timezone.sql', '111_simple_profiles.sql',
]);

export function isResumable(sql, name = '') {
  if (REVIEWED_RESUMABLE.has(name)) return true;
  for (const line of sql.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (!t.startsWith('--')) return false;
    if (/^--\s*resumable(?![\w-])/i.test(t)) return true;
  }
  return false;
}

// Errors that mean "this ADD COLUMN / ADD INDEX was already applied". MySQL and MariaDB use the same codes.
const ALREADY_APPLIED = new Set(['ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME']);

// Reviewed replacements of a migration file. The first 042 completed on MySQL 8 (dev and test databases) but cannot
// run on MariaDB; its repaired successor is the same migration, and 053 converts what the old one left behind.
const SUPERSEDED = {
  '042_saas_runtime.sql': new Set([
    'd01377b822504822c6aec3e6037c5f4211abaf8d4535ef43dd2b1c41f21be66c', // LF
    '32824c0b52010a7e38bd6f7cef5c5aa13f354f2f6856cf81144c869467be68f0', // CRLF checkout
  ]),
  // 142 before review 2026-10-06 aligned to @@collation_database; the reviewed file aligns to field_jobs (the same
  // result wherever the two agree, which is every database the earlier versions ran on: dev and test, never live).
  '142_collation_align.sql': new Set([
    'd784b78d5f070178446c0018a0b5088a73733ab47b4112e9bed3b972f2a060a5', 'df1357560ee99b6d4b403e1a1ecee8d01452fa2c287d8d6b4faa89e6368145e7', // da5f145 LF/CRLF
    'db971e4a839c9b19d025999014bdea3196ae919dc85d562189fc00f4dd689792', '9d58c482ff409e8e94cc1124332938ee7ce68a72d2d9be358f24a4f0f142cadd', // 2010e28 LF/CRLF
    'd50fcc0657df256a6f76de07bbc2993645d874e8b8888bf5015168018ce500ff', '01ae71d0f3673569228bf87063274fc14406a50e1640e50c2135b05c645c3664', // 517ca53 LF/CRLF (no duplicate-key pre-check)
  ]),
};

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// Same file, ignoring how the deploy checked it out (git on Windows may write CRLF), or a reviewed replacement.
function sameMigration(name, sql, recordedChecksum) {
  const lf = sql.replace(/\r\n/g, '\n');
  if ([sha256(sql), sha256(lf), sha256(lf.replace(/\n/g, '\r\n'))].includes(recordedChecksum)) return true;
  return Boolean(SUPERSEDED[name]?.has(recordedChecksum));
}

export async function migrate(dir = path.join(config.root, 'migrations'), { log = () => {} } = {}) {
  const lock = await withAdvisoryLock('migrations', async (connection) => {
    const run = async (sql, params = []) => (await connection.query(sql, params))[0];
    await run('CREATE TABLE IF NOT EXISTS schema_migrations (name VARCHAR(191) PRIMARY KEY, applied_at DATETIME DEFAULT CURRENT_TIMESTAMP)');
    await run('CREATE TABLE IF NOT EXISTS schema_migration_runs (name VARCHAR(191) PRIMARY KEY, checksum CHAR(64) NOT NULL, state VARCHAR(16) NOT NULL, started_at DATETIME DEFAULT CURRENT_TIMESTAMP, finished_at DATETIME NULL)');
    const done = new Set((await run('SELECT name FROM schema_migrations')).map((r) => r.name));
    const recorded = new Map((await run('SELECT name, checksum, state FROM schema_migration_runs')).map((r) => [r.name, r]));
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const applied = [];
    const resumed = [];
    const warnings = [];
    for (const f of files) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');
      const previous = recorded.get(f);
      const incomplete = previous && !done.has(f);
      // A completed migration is history: its file must never change. An incomplete, resumable one may have been
      // fixed (that is the repair), so its new checksum replaces the old one when it is re-run below.
      if (previous && !sameMigration(f, sql, previous.checksum) && !(incomplete && isResumable(sql, f))) {
        if (done.has(f) && previous.state==='complete' && await matchesCampaignSchema(f,sql,previous.checksum,run)) continue;
        throw new Error(`Migration changed after execution: ${f}. Restore the reviewed file; add a new migration instead.`);
      }
      if (done.has(f)) continue;
      if (incomplete) {
        // DDL auto-commits in MySQL/MariaDB. A process dying between statements must be reviewed, not blindly
        // replayed against a partially changed schema, unless the migration is declared safe to replay.
        if (!isResumable(sql, f)) throw new Error(`Incomplete migration ${f}; review schema_migration_runs and restore/repair before restarting.`);
        log('warn', `resuming incomplete migration ${f} (previous state ${previous.state})`);
        await run('UPDATE schema_migration_runs SET checksum = ?, state = "running", started_at = NOW(), finished_at = NULL WHERE name = ?', [checksum, f]);
        resumed.push(f);
      } else {
        await run('INSERT INTO schema_migration_runs (name, checksum, state) VALUES (?, ?, "running")', [f, checksum]);
      }
      try {
        // A migration may leave a warning in @rh_migration_warning (142: a table it skipped because converting it
        // would hit a duplicate key). The runner reports it and carries on instead of failing boot.
        await run('SET @rh_migration_warning = NULL');
        for (const stmt of splitStatements(sql)) {
          // An ADD COLUMN / CREATE INDEX whose column or index already exists is already applied: two branches
          // add the same api_keys columns (046_api_v1 and 040_saas_accounts), live ran 046 first, and a resumed
          // migration meets the columns its first attempt added.
          try { await run(stmt); } catch (e) { if (!ALREADY_APPLIED.has(e.code)) throw e; }
        }
        const [w] = await run('SELECT @rh_migration_warning AS w');
        if (w?.w) {
          const message = `migration ${f}: ${String(w.w)}`;
          warnings.push(message);
          log('warn', message);
        }
        await run('INSERT IGNORE INTO schema_migrations (name) VALUES (?)', [f]);
        await run('UPDATE schema_migration_runs SET state = "complete", finished_at = NOW() WHERE name = ?', [f]);
        applied.push(f);
      } catch (error) {
        await run('UPDATE schema_migration_runs SET state = "failed" WHERE name = ?', [f]).catch(() => {});
        throw error;
      }
    }
    return { applied, resumed, warnings, total: files.length };
  });
  if (!lock.acquired) throw new Error('Migration lock unavailable; refusing startup.');
  return lock.value;
}

// The database server's own version string, e.g. "10.11.10-MariaDB" or "8.0.40". Shown on /healthz so the real
// production engine is visible without database access from outside the host.
let serverVersion = null;
export async function dbServerVersion() {
  if (serverVersion) return serverVersion;
  const r = await one('SELECT VERSION() AS v');
  serverVersion = r ? String(r.v) : null;
  return serverVersion;
}

// SELECT ... FOR UPDATE SKIP LOCKED exists from MySQL 8.0.1 and MariaDB 10.6. Older servers get a plain FOR UPDATE,
// which only waits for the other claimer's short transaction (the claim is re-checked on state, so it stays safe).
export function skipLockedFor(version) {
  const m = String(version || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return false;
  const [major, minor, patch] = m.slice(1).map(Number);
  if (/mariadb/i.test(version)) return major > 10 || (major === 10 && minor >= 6);
  return major > 8 || (major === 8 && (minor > 0 || patch >= 1));
}

export async function supportsSkipLocked() {
  return skipLockedFor(await dbServerVersion());
}

export async function ping() {
  const r = await one('SELECT 1 AS ok');
  return r && r.ok === 1;
}

export async function closePool() {
  if (pool) await pool.end();
  pool = null;
  serverVersion = null;
}
