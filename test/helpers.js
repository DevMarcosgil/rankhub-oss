// Shared test setup. Uses a dedicated database (rankhub_test) on the local MySQL from
// docker-compose.dev.yml, or TEST_DATABASE_URL. Every DB test starts from truncated tables.
import dns from 'node:dns';
import mysql from 'mysql2/promise';

const BASE = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.DATABASE_URL = BASE;
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-test-secret-test-secret';
process.env.JOBS_KEY = process.env.JOBS_KEY || 'test-jobs-key';
process.env.APP_URL = 'http://localhost:3000';
delete process.env.OWNER_EMAIL;
delete process.env.OWNER_PASSWORD;

const u = new URL(BASE);
const dbName = u.pathname.replace(/^\//, '');

// journey.ia.test.js imports src/ia.js (which imports config.js) before this module. config.databaseUrl is
// snapshotted at that import. An unset DATABASE_URL becomes '', and migrate()'s parseDatabaseUrl then throws
// TypeError 'Invalid URL' from inside ensureTestDb. Write the test URL onto the live config object before migrating.
export function pinTestDatabase(config) {
  process.env.DATABASE_URL = BASE;
  if (config) config.databaseUrl = BASE;
}

// The mail tests use *.example.com as a public SMTP/IMAP fixture. Some runners resolve those names to
// 198.18.0.0/15, which isPrivateIp correctly refuses. This stub answers only those fixture names with a
// public documentation address (203.0.113.10). IP literals, local names, and every other host still go
// through the real hostChecker / isPrivateIp path (other hosts use `lookup`, the real resolver by default).
export function stubHostChecker({ lookup } = {}) {
  const previous = dns.promises.lookup;
  const fallback = lookup || previous;
  dns.promises.lookup = async (hostname, options = {}) => {
    const host = String(hostname || '').replace(/\.$/, '').toLowerCase();
    if (host === 'example.com' || host.endsWith('.example.com')) {
      const answers = [{ address: '203.0.113.10', family: 4 }];
      return options && options.all ? answers : answers[0];
    }
    return fallback(hostname, options);
  };
  return () => { dns.promises.lookup = previous; };
}

// Every connection opened here is closed on failure too: a socket left open keeps the test process alive after
// its last test, and `node --test` then never exits (a hung test file holds the shared test lock).
export async function ensureTestDb() {
  const { config } = await import('../src/config.js');
  pinTestDatabase(config);
  const admin = await mysql.createConnection({ host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) });
  try {
    await admin.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4`);
  } finally {
    await admin.end().catch(() => admin.destroy());
  }
  const { migrate, closePool } = await import('../src/db.js');
  try { await migrate(); } catch (e) { await closePool().catch(() => {}); throw e; }
}

export async function resetTables() {
  const { q } = await import('../src/db.js');
  const rows = await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ?', [dbName]);
  for (const r of rows) {
    const t = r.t || r.TABLE_NAME;
    if (t === 'schema_migrations' || t === 'schema_migration_runs') continue;
    await q(`DELETE FROM \`${t}\``);
  }
}

export async function dbAvailable() {
  try {
    await ensureTestDb();
    return true;
  } catch (e) {
    console.error('TEST DB UNAVAILABLE:', e.message);
    return false;
  }
}

export function cookieFrom(res) {
  const set = res.headers['set-cookie'];
  const arr = Array.isArray(set) ? set : set ? [set] : [];
  return arr.map((c) => c.split(';')[0]).join('; ');
}

// A real browser-style CSRF handshake, shared by route tests. Security-negative
// tests keep using raw app.inject() so missing/invalid tokens are never hidden.
export function createBrowser(app, { cookie = '' } = {}) {
  const jar = new Map();
  const merge = value => {
    for (const part of String(value || '').split(/;\s*/)) {
      const at = part.indexOf('=');
      if (at > 0) jar.set(part.slice(0, at), part.slice(at + 1));
    }
  };
  merge(cookie);
  const cookies = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  const receive = response => {
    for (const line of [].concat(response.headers['set-cookie'] || [])) {
      const part = line.split(';')[0];
      if (/max-age=0/i.test(line)) jar.delete(part.split('=')[0]); else merge(part);
    }
    return response;
  };
  const request = async options => {
    if (typeof options === 'string') options = { url: options };
    const method = String(options.method || 'GET').toUpperCase();
    const headers = { ...options.headers };
    if (headers.cookie) merge(headers.cookie);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !headers.authorization && options.url !== '/api/ghl/webhook') {
      receive(await app.inject({ method: 'GET', url: '/login', headers: { cookie: cookies() } }));
      headers['x-csrf-token'] = decodeURIComponent(jar.get('rh_csrf') || '');
    }
    headers.cookie = cookies();
    return receive(await app.inject({ ...options, method, headers }));
  };
  return { request, inject: request, get: (url, headers = {}) => request({ url, headers }), post: (url, payload = {}, headers = {}) => request({ method: 'POST', url, payload, headers }), cookie: cookies };
}

// Migration 253: a report is made with no live link; the owner makes one (and replaces it) with "new link", which returns the
// address once. Returns the token. Calling it again rotates: the earlier token stops working.
export async function reportLink(app, cookie, reportId) {
  const res = await createBrowser(app, { cookie }).request({ method: 'POST', url: `/x/reports/${reportId}/rotate-token` });
  const token = new URL(res.headers.location, 'http://x').searchParams.get('new_link');
  if (!token) throw new Error(`rotate-token gave no link (status ${res.statusCode})`);
  return token;
}

// Stateless adapter for older tests that already pass an explicit session cookie.
export function browserRequest(app, options) {
  return createBrowser(app, { cookie: options.headers?.cookie || '' }).request(options);
}

// Migration 253: customer links to documents are hashed and shown once, so a document read holds no address. A test that
// needs to open /d/<token> mints a link for the document (any status; a draft's link still answers 404) and gets the
// address back. `doc` is a document row or view, or a bare id.
export async function docPath(doc) {
  const { q } = await import('../src/db.js');
  const { mintLink } = await import('../src/crm/public-links.js');
  const id = Number(typeof doc === 'object' ? doc.id : doc);
  const [row] = await q('SELECT workspace_id, project_id FROM crm_documents WHERE id=?', [id]);
  if (!row) throw new Error(`docPath: no document ${id}`);
  return `/d/${await mintLink({ workspaceId: row.workspace_id, projectId: row.project_id }, 'document', id, { source: 'test' })}`;
}

// HTTP signup deliberately starts with SEO only. Provision the fixture's named apps
// through the normal entitlement writer, leaving the plan, role and project scope intact.
export async function grantTestApps(workspaceId, apps) {
  const { setWorkspaceApps } = await import('../src/entitlements.js');
  await setWorkspaceApps(workspaceId, apps, { source: 'owner' });
}
