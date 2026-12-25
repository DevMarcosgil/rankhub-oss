// SEO Fix Engine routes (migration 715): POST /api/seo/fix-plans/generate must
// accept the project the signed-in page sends (project_id in the JSON body) and
// store a draft plan. Regression: in production the Draft button failed with
// project_required for a selected project (Dec 9, 2026).
process.env.SEO_FIX_ENGINE = '1';
process.env.GEOCODE_ENABLED = '0';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app; let cookie; let csrf; let projectId;
before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  app = await buildApp({ logger: false });
  const { workspaceId, userId } = await createWorkspaceWithOwner({ name: 'Fix Engine WS', email: 'fixengine@example.com', password: 'x'.repeat(12) });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Fix Engine Site', 'fixengine.example']);
  projectId = p.insertId;
  const token = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 });
  cookie = `rh_session=${token}`;
  const page = await app.inject({ method: 'GET', url: '/', headers: { cookie } });
  const setCookies = [].concat(page.headers['set-cookie'] || []);
  const csrfCookie = setCookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('rh_csrf='));
  assert.ok(csrfCookie, 'the app must set the rh_csrf cookie');
  csrf = decodeURIComponent(csrfCookie.slice('rh_csrf='.length));
  cookie = `${cookie}; ${csrfCookie}`;
});
const post = (payload) => app.inject({
  method: 'POST',
  url: '/api/seo/fix-plans/generate',
  headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrf },
  payload: JSON.stringify(payload),
});
after(async () => { await app?.close(); await closePool(); });

test('generate accepts project_id in the body and stores a draft plan', async () => {
  const res = await post({ project_id: projectId, domain: 'fixengine.example', issues: [{ id: 'broken_internal_link', url: 'https://fixengine.example/gone', status: 404 }] });
  assert.equal(res.statusCode, 201, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.project_id, projectId);
  assert.ok(body.fix_plan_id > 0);
  const rows = await q('SELECT id, status FROM seo_fix_plans WHERE id = ?', [body.fix_plan_id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'draft');
});

test('generate without a project still refuses with project_required', async () => {
  const res = await post({ domain: 'fixengine.example', issues: [] });
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(JSON.parse(res.body).error, 'project_required');
});
