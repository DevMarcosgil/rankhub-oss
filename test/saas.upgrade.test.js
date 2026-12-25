// Upgrade path for the live database (ops.example.com). Builds a throwaway database at main's schema (every
// migration that has run in production, applied by main's runner rules), seeds it like production (one
// internal workspace, the owner plus a member, 3 projects, keywords, jobs, a plaintext Google connector with
// per-project picks, a legacy key and an API v1 key), then runs the current migrate() and the startup sealing
// step. Asserts nothing is lost, the owner still logs in, old session cookies stay valid, and keys keep
// working with the right scopes. Uses its own database (<test db>_upgrade), dropped and recreated each run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

const base = new URL(process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test');
const dbName = `${base.pathname.replace(/^\//, '')}_upgrade`;
base.pathname = `/${dbName}`;
process.env.TEST_DATABASE_URL = base.toString();

const { createBrowser } = await import('./helpers.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS = path.join(ROOT, 'migrations');

// Migrations that have NOT run in production yet (live healthz after PR #12: main = 001..038, 041_local_volume,
// 046_api_v1, 050_backlink_engine). Everything else in migrations/ is main's and is applied as "already live".
const NOT_LIVE = /^(04[0-5]_(saas|google_targets_merge)|04[1-4]_saas_|047_api_key_scopes|05[1-9]_|0[6-9]\d_|[1-9]\d\d_)/;
export const liveFiles = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort().filter((f) => !NOT_LIVE.test(f));
export const newFiles = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort().filter((f) => NOT_LIVE.test(f));

function splitStatements(sql) {
  return sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
}

let admin;
let available = true;
try {
  admin = await mysql.createConnection({ host: base.hostname, port: Number(base.port || 3306), user: decodeURIComponent(base.username), password: decodeURIComponent(base.password), multipleStatements: false });
} catch (e) {
  available = false;
  console.error('TEST DB UNAVAILABLE:', e.message);
}

test('main schema + production-like data survives the new migrations; owner can still log in', { skip: !available && 'no test DB' }, async () => {
  await admin.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
  await admin.query(`CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4`);
  await admin.query(`USE \`${dbName}\``);

  // 1. Production schema, exactly as main's runner built it (name order, duplicate column/index skipped).
  await admin.query('CREATE TABLE schema_migrations (name VARCHAR(191) PRIMARY KEY, applied_at DATETIME DEFAULT CURRENT_TIMESTAMP)');
  for (const f of liveFiles()) {
    for (const stmt of splitStatements(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'))) {
      try { await admin.query(stmt); } catch (e) { if (e.code !== 'ER_DUP_FIELDNAME' && e.code !== 'ER_DUP_KEYNAME') throw new Error(`${f}: ${e.message}`); }
    }
    await admin.query('INSERT INTO schema_migrations (name) VALUES (?)', [f]);
  }

  // 2. Production-like seed.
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
  await admin.query('INSERT INTO jobs (workspace_id, type, payload, state) VALUES (?, "rank_check", ?, "done"), (?, "site_audit", ?, "queued")', [wid, JSON.stringify({ projectId: projectIds[0] }), wid, JSON.stringify({ projectId: projectIds[1] })]);
  const googleConfig = { refresh_token: 'plain-refresh', propertyId: 'properties/1', targets: { [projectIds[0]]: { propertyId: 'properties/111', siteUrl: 'sc-domain:acmeproperty.example' }, [projectIds[1]]: { propertyId: 'properties/222', siteUrl: 'sc-domain:acmeroofing.example' } } };
  await admin.query('INSERT INTO connectors (workspace_id, kind, config, status) VALUES (?, "google", ?, "connected")', [wid, JSON.stringify(googleConfig)]);
  const legacyRaw = 'rh_' + crypto.randomBytes(24).toString('base64url');
  const apiRaw = 'rh_' + crypto.randomBytes(24).toString('base64url');
  const h = (raw) => crypto.createHash('sha256').update(raw).digest('hex');
  await admin.query('INSERT INTO api_keys (workspace_id, name, prefix, key_hash) VALUES (?, "legacy", ?, ?)', [wid, legacyRaw.slice(0, 10), h(legacyRaw)]);
  await admin.query('INSERT INTO api_keys (workspace_id, created_by, name, prefix, key_hash) VALUES (?, ?, "claude code", ?, ?)', [wid, own.insertId, apiRaw.slice(0, 10), h(apiRaw)]);
  // A cookie issued by main's app before the upgrade (no session version field).
  const oldCookie = `rh_session=${signSession({ uid: own.insertId, wid, exp: Date.now() + 86400000 })}`;

  const counts = async () => {
    const out = {};
    for (const t of ['workspaces', 'users', 'projects', 'keywords', 'jobs', 'connectors', 'api_keys']) out[t] = Number((await admin.query(`SELECT COUNT(*) AS n FROM \`${t}\``))[0][0].n);
    return out;
  };
  const before = await counts();
  const liveCount = Number((await admin.query('SELECT COUNT(*) AS n FROM schema_migrations'))[0][0].n);

  // 3. The upgrade, as server.js runs it: migrate(), then seal plaintext connectors when a key is set.
  process.env.CONNECTOR_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
  const { migrate, q, one, closePool } = await import('../src/db.js');
  const result = await migrate();
  assert.deepEqual(result.applied, newFiles(), 'exactly the not-yet-live migrations run');
  assert.equal(result.total, liveCount + newFiles().length);
  const { sealLegacyConnections } = await import('../src/seal-connections.js');
  assert.deepEqual(await sealLegacyConnections({ apply: true }), { apply: true, connectionsRequiringMigration: 1, encryptedConnectionsVerified: 0 });
  assert.deepEqual(await sealLegacyConnections({ apply: true }), { apply: true, connectionsRequiringMigration: 0, encryptedConnectionsVerified: 1 }, 'sealing is idempotent');
  assert.equal((await migrate()).applied.length, 0, 'a second boot applies nothing');

  // 4. Nothing lost.
  assert.deepEqual(await counts(), before);
  const owner = await one('SELECT * FROM users WHERE email = "owner@example.com"');
  assert.equal(owner.role, 'owner');
  assert.ok(owner.email_verified_at, 'existing users count as verified');
  assert.equal(Number(owner.session_version), 0);
  assert.equal((await q('SELECT * FROM keywords')).length, 9);
  const targets = await q('SELECT project_id, property_id, site_url FROM google_project_targets ORDER BY project_id');
  assert.deepEqual(targets.map((t) => [t.project_id, t.property_id]), [[projectIds[0], 'properties/111'], [projectIds[1], 'properties/222']], 'per-project Google picks carried into the table');
  const sealed = (await one('SELECT config FROM connectors WHERE kind = "google"')).config;
  assert.equal((typeof sealed === 'string' ? JSON.parse(sealed) : sealed).v, 1);
  const { unseal } = await import('../src/vault.js');
  assert.equal(unseal(sealed, `${wid}:google`).refresh_token, 'plain-refresh', 'sealed config decrypts to the original');
  const keys = await q('SELECT name, scopes FROM api_keys ORDER BY id');
  const scopesOf = (k) => (k.scopes == null ? null : typeof k.scopes === 'string' ? JSON.parse(k.scopes) : k.scopes);
  assert.equal(scopesOf(keys[0]), null, 'pre-API legacy key stays read-only');
  assert.deepEqual(scopesOf(keys[1]), ['read', 'run', 'write', 'publish'], 'API v1 key keeps its user permissions');

  // 5. The owner logs in; an old cookie still works; keys behave.
  const { buildApp } = await import('../src/app.js');
  const app = await buildApp({ logger: false });
  try {
    const browser = createBrowser(app);
    const login = await browser.post('/login', { email: 'owner@example.com', password });
    assert.equal(login.statusCode, 302);
    assert.notEqual(login.headers.location, '/login');
    assert.equal((await browser.get('/overview')).statusCode, 200);
    const wrong = await createBrowser(app).post('/login', { email: 'owner@example.com', password: 'wrong password 1' });
    assert.notEqual(wrong.statusCode, 302);
    assert.equal((await app.inject({ url: '/overview', headers: { cookie: oldCookie } })).statusCode, 200, 'pre-upgrade session cookie stays valid');
    const me = await app.inject({ url: '/api/v1/me', headers: { authorization: `Bearer ${apiRaw}` } });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.email, 'owner@example.com');
    assert.equal((await app.inject({ url: '/api/v1/projects', headers: { authorization: `Bearer ${legacyRaw}` } })).json().count, 3);
    assert.equal((await app.inject({ method: 'POST', url: '/api/v1/projects', headers: { authorization: `Bearer ${legacyRaw}` }, payload: { domain: 'x.example' } })).statusCode, 403);
    // Signup stays closed on live (deploy.py sets SIGNUP_ENABLED=0); checked by the config, not here.
  } finally {
    await app.close();
    await closePool();
    await admin.end();
  }
});
