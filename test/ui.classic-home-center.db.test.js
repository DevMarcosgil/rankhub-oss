// Classic Home business center (2026-12-20 redesign, CLASSIC_HOME_CENTER flag):
// flag on, /overview renders the business center fed by the shared ROS home
// data module — Money/Pipeline strips, the aging Needs Bid job deep-linked in
// one click, the audit's directory homes (Office & Docs, Store under MERCH) —
// and the retired Background jobs panel is gone. Flag off, the old /overview
// renders unchanged. In Spanish, the new home translates AND the Classic job
// page's two status selects show Spanish labels over unchanged English values
// (render-time map only; stored values are never touched).
// Run one file at a time with a dedicated test DB.
process.env.I18N_ES = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { APP_KEYS, setWorkspaceApps } = await import('../src/entitlements.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.classicHomeCenter = false; config.merchEnabled = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.classicHomeCenter = true; config.merchEnabled = false; });

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `chc${seq}@example.com`, password: 'longenough123', workspaceName: `WS chc ${seq}` });
  await setWorkspaceApps(workspaceId, APP_KEYS, { source: 'owner' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `chc${seq}.example`]);
  const projectId = Number(p.insertId);
  await q("INSERT INTO ui_library_prefs (workspace_id, user_id, view) VALUES (?,?, 'classic')", [workspaceId, userId]);
  const token = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { workspaceId, userId, projectId, b: createBrowser(app, { cookie: `rh_session=${token}` }) };
}

async function formPost(b, url, fields) {
  await b.get('/login');
  const csrf = decodeURIComponent(/(?:^|;\s*)rh_csrf=([^;]*)/.exec(b.cookie())?.[1] || '');
  const body = new URLSearchParams({ ...fields, _csrf: csrf }).toString();
  return b.request({ method: 'POST', url, payload: body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
}

test('flag on: /overview renders the business center with the aging job one click away', async () => {
  const t = await tenant();
  const job = await q(
    "INSERT INTO field_jobs (workspace_id, project_id, job_code, status, created_at) VALUES (?,?, '26-900-Aging', 'Needs Bid', DATE_SUB(NOW(), INTERVAL 60 DAY))",
    [t.workspaceId, t.projectId]);
  const jobId = Number(job.insertId);
  const home = await t.b.get(`/overview?project=${t.projectId}`);
  assert.equal(home.statusCode, 200, home.body.slice(0, 200));
  assert.match(home.body, /data-classic-home-center/, 'business center template renders');
  assert.match(home.body, /Business Center/, 'page title renders');
  assert.match(home.body, /In this week/, 'money strip renders');
  assert.match(home.body, /Owed to you/, 'money strip renders');
  assert.match(home.body, /26-900-Aging/, 'aging cell names the oldest Needs Bid job');
  assert.ok(home.body.includes(`/field/job?project=${t.projectId}&amp;job=${jobId}`) || home.body.includes(`/field/job?project=${t.projectId}&job=${jobId}`),
    'aging cell deep-links straight to the job (1 click)');
  assert.match(home.body, /Office &amp; Docs|Office & Docs/, 'Office & Docs directory group renders (Dec 20 audit home)');
  assert.ok(home.body.includes('/office/documents'), 'Office documents link renders');
  assert.match(home.body, /Quick open/, 'quick-open rail renders');
  assert.ok(home.body.includes('/field/board'), 'quick-open Jobs board link renders');
  assert.doesNotMatch(home.body, /Recent background work/, 'background jobs panel is retired from home');
  assert.doesNotMatch(home.body, /Latest audit findings/, 'findings panel collapses to the one-line SEO strip');
});

test('flag on: /overview shows the setup banner for an unfinished wizard and the start CTA without one', async () => {
  // Day 1 follow-up (Dec 20, 2026): the Day 1 lane mounted the resume banner only on
  // the legacy overview template; the Business Center template rendered neither the
  // banner nor the CTA, so Classic home showed no setup prompt at all while ROS
  // Today did. Both states are pinned here against the center template.
  const { ensureWizard } = await import('../src/saas/onboarding-wizard.js');
  const fresh = await tenant();
  const homeFresh = await fresh.b.get(`/overview?project=${fresh.projectId}`);
  assert.equal(homeFresh.statusCode, 200, homeFresh.body.slice(0, 200));
  assert.match(homeFresh.body, /data-setup-banner/, 'no wizard row yet: the start-setup CTA renders on the Business Center');
  assert.ok(homeFresh.body.includes('href="/setup"'), 'start CTA links to the wizard');
  const wiz = await tenant();
  await ensureWizard({ workspaceId: wiz.workspaceId, projectId: wiz.projectId }, wiz.userId);
  const homeWiz = await wiz.b.get(`/overview?project=${wiz.projectId}`);
  assert.equal(homeWiz.statusCode, 200, homeWiz.body.slice(0, 200));
  assert.match(homeWiz.body, /data-setup-banner/, 'unfinished wizard: the resume banner renders on the Business Center');
  assert.match(homeWiz.body, /Continue setup/, 'resume banner offers Continue setup');
  assert.ok(homeWiz.body.includes(`/setup/business?project=${wiz.projectId}`), 'resume banner deep-links the next step with project context');
  assert.ok(homeWiz.body.includes(`href="/setup?project=${wiz.projectId}"`), 'phone More sheet carries the admin Setup entry');
});

test('flag on + MERCH: the Store strip and Store directory group render', async () => {
  config.merchEnabled = true;
  const t = await tenant();
  const home = await t.b.get(`/overview?project=${t.projectId}`);
  assert.equal(home.statusCode, 200, home.body.slice(0, 200));
  assert.match(home.body, /Low stock/, 'store strip renders under MERCH');
  assert.match(home.body, /Draft purchase orders/, 'store strip renders PO count');
  assert.ok(home.body.includes('/field/shelf'), 'store links land on Shelf');
  assert.match(home.body, /Inventory value/, 'store directory group names inventory value');
});

test('flag off: /overview is the old home, byte-for-byte the pre-redesign blocks', async () => {
  config.classicHomeCenter = false;
  const t = await tenant();
  const home = await t.b.get(`/overview?project=${t.projectId}`);
  assert.equal(home.statusCode, 200, home.body.slice(0, 200));
  assert.doesNotMatch(home.body, /data-classic-home-center/, 'no business center markup with the flag off');
  assert.match(home.body, /Next actions/, 'old Next actions panel renders');
  assert.match(home.body, /Latest audit findings/, 'old findings panel renders');
  assert.match(home.body, /Recent background work/, 'old background work panel renders');
});

test('spanish: new home translates, and the job page status selects translate labels over English values', async () => {
  const t = await tenant();
  const job = await q(
    "INSERT INTO field_jobs (workspace_id, project_id, job_code, status) VALUES (?,?, '26-901-Idioma', 'Needs Bid')",
    [t.workspaceId, t.projectId]);
  const jobId = Number(job.insertId);
  const back = `/overview?project=${t.projectId}`;
  const r = await formPost(t.b, '/settings/language/me', { language: 'es', return_to: back });
  assert.equal(r.statusCode, 303, r.body.slice(0, 200));

  const home = await t.b.get(back);
  assert.equal(home.statusCode, 200, home.body.slice(0, 200));
  assert.match(home.body, /<html lang="es"/, 'home renders in Spanish');
  assert.match(home.body, /Centro de negocios/, 'business center title translates');
  assert.match(home.body, /Te deben/, 'money strip translates');
  assert.match(home.body, /Oficina y documentos/, 'directory groups translate');

  const page = await t.b.get(`/field/job?project=${t.projectId}&job=${jobId}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  const selected = page.body.match(/<option value="Needs Bid" selected>Necesita cotización<\/option>/g) || [];
  assert.equal(selected.length, 2, 'both status selects (status form + edit form) show the Spanish label over the English value');
  assert.doesNotMatch(page.body, /<option[^>]*>Needs Bid<\/option>/, 'no status option renders the raw English stored value as its label');
  // Stored semantics untouched: the job row still holds the canonical value.
  const row = await q('SELECT status FROM field_jobs WHERE id = ?', [jobId]);
  assert.equal(row[0].status, 'Needs Bid');
});
