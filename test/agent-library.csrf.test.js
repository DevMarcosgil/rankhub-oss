// Agent Library CSRF regression (2026-12-15): the Classic page
// (views/agents/index.ejs) submits through an inline fetch helper. That helper
// originally sent ONLY 'content-type: application/json' — no x-csrf-token
// header, no _csrf field — so installSecurity refused every Library write from
// a real browser session with 403 csrf_invalid ("Reload this page and submit
// the form again."), while API-key clients and the test browser (which sends
// the header itself) never noticed. Create, edit, hire, duplicate, status and
// delete all ride the same helper, so all were broken the same way.
//
// This suite mounts the REAL installSecurity hook + the Agent Library plugin
// (in-memory store) the way test/api.ghl.test.js mounts the full app, and
// replays the page's exact request shape:
//   (1) session cookie only, no token  -> 403 csrf_invalid, nothing created
//   (2) session cookie + the x-csrf-token header the fixed page sends
//       -> 201, and the package is listed
//   (3) a static guard pinning the header in the view itself
// The security hook's write rate limiter uses the test DB (security_rate_limits
// is the ONLY table the mounted hooks touch, so this suite ensures just that
// table — DDL copied from migrations/040_saas_accounts.sql — instead of a full
// migrate); the library store itself is in-memory.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';
import { cookieFrom } from './helpers.js';

const { config } = await import('../src/config.js');
const Fastify = (await import('fastify')).default;
const fastifyCookie = (await import('@fastify/cookie')).default;
const { installSecurity } = await import('../src/security.js');
const { mountAgentLibrary } = await import('../src/routes/agent-library-plugin.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

const KNOWN_TOOL = MCP_TOOLS[0].name;
const SESSION = 'agent-library-csrf-test-session';
let app;

async function ensureRateLimitTable() {
  // helpers.js has already pointed DATABASE_URL at the test DB (TEST_DATABASE_URL
  // when the runner provides one, else the shared rankhub_test default).
  const url = new URL(config.databaseUrl);
  const db = url.pathname.replace(/^\//, '');
  url.pathname = '/'; // server-level connection: the database may not exist yet
  const admin = await mysql.createConnection(url.toString());
  try {
    await admin.query(`CREATE DATABASE IF NOT EXISTS \`${db}\` CHARACTER SET utf8mb4`);
    await admin.query(`USE \`${db}\``);
    await admin.query(`CREATE TABLE IF NOT EXISTS security_rate_limits (
      bucket_hash CHAR(64) PRIMARY KEY,
      hits INT NOT NULL DEFAULT 1,
      expires_at DATETIME NOT NULL,
      INDEX idx_rate_expiry (expires_at)
    )`);
  } finally { await admin.end().catch(() => {}); }
}

before(async () => {
  await ensureRateLimitTable();
  app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  // Signed-in browser-session stub: the real app's auth layer populates
  // req.auth / req.packScope before installSecurity runs. Owner role,
  // internal workspace, one fixed project scope.
  app.addHook('preHandler', async (req) => {
    req.auth = { kind: 'session', user: { id: 10, role: 'owner', email_verified_at: '2026-01-01T00:00:00Z' }, workspace: { id: 1, plan: 'internal' } };
    req.packScope = { workspaceId: 1, projectId: 2, userId: 10 };
  });
  installSecurity(app);
  mountAgentLibrary(app, { inMemory: true, enabled: true });
  await app.ready();
});
after(async () => { await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });

function payload(over = {}) {
  return {
    name: 'CSRF Check Agent',
    role: 'Proves the library page can save',
    brief: { job: 'Answer every new lead within 5 minutes.', facts_rule: 'Facts only from the job record.', anti_jobs: ['Never quote a price'], voice: 'Short and warm.' },
    tool_allowlist: [KNOWN_TOOL],
    credential_scope: { mode: 'review_only', scopes: [] },
    done_conditions: { done_when: ['Lead answered'], does_not_count: ['An unapproved draft'] },
    kill_criteria: ['Stop if the lead says STOP'],
    flow_bindings: [],
    ...over,
  };
}

// The page GET is how a browser receives its rh_csrf cookie; harvest it the
// same way the browser would (helpers.createBrowser does the same for forms).
async function harvestCsrf() {
  const res = await app.inject({ method: 'GET', url: '/agents?project=2', headers: { cookie: `rh_session=${SESSION}` } });
  assert.equal(res.statusCode, 200, res.body);
  const pair = cookieFrom(res).split('; ').find((c) => c.startsWith('rh_csrf='));
  assert.ok(pair, 'the page GET must set the rh_csrf cookie');
  return decodeURIComponent(pair.slice('rh_csrf='.length));
}

const sessionCookie = (csrf) => `rh_session=${SESSION}; rh_csrf=${csrf}`;

test('a session POST with the cookie but NO token is refused csrf_invalid — the live bug, replayed', async () => {
  const csrf = await harvestCsrf();
  // Exactly what the unfixed page sent: cookie + JSON body, no token anywhere.
  const res = await app.inject({
    method: 'POST', url: '/api/agents/packages?project=2',
    headers: { cookie: sessionCookie(csrf), 'content-type': 'application/json' },
    payload: payload(),
  });
  assert.equal(res.statusCode, 403, res.body);
  assert.equal(res.json().error, 'csrf_invalid');
  const list = await app.inject({ method: 'GET', url: '/api/agents/packages?project=2', headers: { cookie: sessionCookie(csrf) } });
  assert.equal(list.json().packages.length, 0, 'the refused write created nothing');
});

test('a session POST with the x-csrf-token header succeeds and the package is listed', async () => {
  const csrf = await harvestCsrf();
  const res = await app.inject({
    method: 'POST', url: '/api/agents/packages?project=2',
    headers: { cookie: sessionCookie(csrf), 'content-type': 'application/json', 'x-csrf-token': csrf },
    payload: payload(),
  });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.json().package.name, 'CSRF Check Agent');
  const list = await app.inject({ method: 'GET', url: '/api/agents/packages?project=2', headers: { cookie: sessionCookie(csrf) } });
  assert.equal(list.json().packages.length, 1);
  assert.equal(list.json().packages[0].name, 'CSRF Check Agent');
});

test('classic view: the fetch helper reads the csrf-token meta tag and sends the header (static guard)', () => {
  const view = readFileSync(new URL('../views/agents/index.ejs', import.meta.url), 'utf8');
  assert.ok(view.includes("'x-csrf-token'"), 'agents view must send the csrf token header on its API calls');
  assert.ok(/meta\[name=.csrf-token.\]|meta\[name="csrf-token"\]/.test(view), 'agents view must read the token from the csrf-token meta tag');
});
