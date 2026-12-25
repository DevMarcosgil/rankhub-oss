// PM Facility Links: DISCRIMINATING SMOKE for the RENDERED task-cards + calendar page
// (2026-12-20 polish lane). Before this lane, the onboarding stepper's cards/calendar link
// pointed at the raw JSON API (/api/pm/facility/cards). This smoke drives the FULL production
// app stack (buildApp from src/app.js) and asserts the new page route:
//   - signed-in GET /pm/facility/cards?project&property -> 200 text/html containing a seeded
//     card's code, title and real due date, plus the calendar and completion-history sections;
//   - the response is NOT the JSON API payload (no JSON content type, no '"rules"' envelope);
//   - signed-out GET -> 302 to /login;
//   - the onboarding stepper and the Classic property page now link to the rendered page.
// On the pre-polish tree the first assertion fails with the app 404 — that is the point.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.PM_FACILITY_LINKS = '1';
delete process.env.PM_FACILITY_REMINDERS;

const { ensureTestDb, resetTables, createBrowser } = await import('./helpers.js');
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { seedPropertyManagement } = await import('../src/pm/seeds.js');
const pm = await import('../src/pm/properties.js');
const { createContactTx } = await import('../src/crm/store.js');

let app;
before(async () => { app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

async function home() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'pmfl-cards@example.org', password: 'longenough123', workspaceName: 'PM Facility Cards Page', plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['pm', 'crm', 'books'], { source: 'owner' });
  const projectId = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Rentals','pmfl-cards.example')", [workspaceId])).insertId);
  const scope = { workspaceId, userId, projectId };
  await seedPropertyManagement(scope);
  const property = await pm.createProperty(scope, { name: 'Cards House', kind: 'residential', unit_labels: 'Main' });
  const staff = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const anon = createBrowser(app);
  // Seed the rental template through the real onboarding step, as production does.
  const post = (step, extra = {}) => staff.post('/api/pm/facility/onboarding/step', { project_id: projectId, property_id: property.id, step, ...extra });
  await post('property'); await post('units'); await post('ownership');
  const tpl = await post('template', { template_key: 'rental_residential' });
  assert.equal(tpl.statusCode, 200, tpl.body);
  return { scope, property, staff, anon };
}

test('CARDS PAGE: signed-in page renders seeded cards + calendar as HTML, not JSON', async () => {
  const { scope, property, staff } = await home();
  const page = await staff.get(`/pm/facility/cards?project=${scope.projectId}&property=${property.id}`);
  assert.equal(page.statusCode, 200, `expected 200 cards page, got ${page.statusCode}: ${String(page.body).slice(0, 300)}`);
  assert.match(page.headers['content-type'] || '', /text\/html/, 'page must be HTML');
  assert.doesNotMatch(page.body, /"rules"\s*:/, 'page must not be the JSON API envelope');
  assert.match(page.body, /Task cards &amp; calendar|Task cards & calendar/);
  assert.match(page.body, /PMR-01/, 'seeded card code renders');
  assert.match(page.body, /Change the HVAC filter/, 'seeded card title renders');
  const rule = (await q('SELECT next_due_on FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND property_id=? AND sf_code=?', [scope.workspaceId, scope.projectId, property.id, 'PMR-01']))[0];
  const due = rule.next_due_on instanceof Date ? rule.next_due_on.toISOString().slice(0, 10) : String(rule.next_due_on).slice(0, 10);
  assert.ok(page.body.includes(due), `seeded card real due date ${due} renders on the page and calendar`);
  assert.match(page.body, /Completion history/);
  assert.doesNotMatch(page.body, /Page not found/);
});

test('CARDS PAGE: signed-out redirects to login; JSON API still works signed-in', async () => {
  const { scope, property, staff, anon } = await home();
  const page = await anon.get(`/pm/facility/cards?project=${scope.projectId}&property=${property.id}`);
  assert.equal(page.statusCode, 302, `expected 302 to login, got ${page.statusCode}`);
  assert.match(page.headers.location || '', /\/login/);
  const api = await staff.get(`/api/pm/facility/cards?project=${scope.projectId}&property=${property.id}`);
  assert.equal(api.statusCode, 200, api.body);
  assert.equal(api.json().rules.length, 8, 'JSON API unchanged: 8 seeded rules');
});

test('CARDS PAGE: stepper and property page link to the rendered page (discoverability)', async () => {
  const { scope, property, staff } = await home();
  const want = `/pm/facility/cards?project=${scope.projectId}&property=${property.id}`;
  const stepper = await staff.get(`/pm/facility/onboarding?project=${scope.projectId}&property=${property.id}`);
  assert.equal(stepper.statusCode, 200, stepper.body);
  assert.ok(String(stepper.body).replace(/&amp;/g, '&').includes(want), 'stepper links to the rendered cards page');
  const prop = await staff.get(`/pm/property?project=${scope.projectId}&id=${property.id}`);
  assert.equal(prop.statusCode, 200, `property page: ${prop.statusCode}`);
  assert.ok(String(prop.body).replace(/&amp;/g, '&').includes(want), 'property page Facility & links section links to the cards page');
});

test('CALENDAR HEADING: every Calendar heading year is the year of the entries under it', async () => {
  const { scope, property, staff } = await home();
  const page = await staff.get(`/pm/facility/cards?project=${scope.projectId}&property=${property.id}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  const headings = [...page.body.matchAll(/Calendar \u2014 (\d{4})/g)].map((m) => m[1]);
  assert.ok(headings.length >= 1, 'at least one Calendar heading renders');
  const entryYears = new Set([...page.body.matchAll(/\b(20\d\d)-\d\d-\d\d\b/g)].map((m) => m[1]));
  assert.ok(entryYears.size >= 1, 'dated entries render');
  for (const y of headings) assert.ok(entryYears.has(y), `heading year ${y} must be a year actually plotted (entries: ${[...entryYears]})`);
  const rule = (await q('SELECT next_due_on FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND property_id=? AND sf_code=?', [scope.workspaceId, scope.projectId, property.id, 'PMR-01']))[0];
  const dueYear = String(rule.next_due_on instanceof Date ? rule.next_due_on.toISOString().slice(0, 10) : String(rule.next_due_on).slice(0, 10)).slice(0, 4);
  assert.ok(headings.includes(dueYear), `heading includes the seeded card due year ${dueYear} (headings: ${headings})`);
  const thisYear = String(new Date().getUTCFullYear());
  if (!entryYears.has(thisYear)) assert.ok(!headings.includes(thisYear), `no heading may claim the current year ${thisYear} when nothing is plotted in it`);
});

test('ONBOARDING DONE-STATE: Links issue form and Template re-apply control survive step completion', async () => {
  // Regression for the 2026-12-20 signed-in verification finding: formFor() returned ''
  // for every done step, so once the Links step was done the page offered ONLY the
  // revoke form - a revoked/lost link could never be re-issued and a second
  // owner/worker could never be given one; the Template step likewise lost its
  // apply control. Both forms must render with the step done.
  const { scope, property, staff } = await home();
  const owner = await createContactTx(scope, { name: 'Olivia Owner', email: 'olivia@example.org' });
  const worker = await createContactTx(scope, { name: 'Walt Worker', email: 'walt@example.org' });
  const post = (step, extra = {}) => staff.post('/api/pm/facility/onboarding/step', { project_id: scope.projectId, property_id: property.id, step, ...extra });
  await post('cards');
  await post('people', { assignments: { manager_coordinator: null } });
  const done = await post('links', { owner_contact_id: owner.id, worker_contact_id: worker.id });
  assert.equal(done.statusCode, 200, done.body);
  assert.equal(done.json().state.completed_count, 7, 'all 7 steps done before the page is read');

  const page = await staff.get(`/pm/facility/onboarding?project=${scope.projectId}&property=${property.id}`);
  assert.equal(page.statusCode, 200, page.body);
  // (a) Links step, DONE: the issue form is still there (kind contact inputs + issue button).
  assert.ok(page.body.includes('name="step" value="links"'), 'done Links step still renders the issue form');
  assert.ok(page.body.includes('name="owner_contact_id"'), 'issue form still takes an owner contact id');
  assert.ok(page.body.includes('name="worker_contact_id"'), 'issue form still takes a worker contact id');
  assert.ok(page.body.includes('Issue links (a new link replaces'), 'issue button is labeled for the done state');
  // The revoke form stays, alongside - not instead of - the issue form.
  assert.ok(page.body.includes('/api/pm/facility/links/revoke'), 'revoke form still present');
  // (b) Template step, DONE: the apply control is still there, labeled as a re-apply.
  assert.ok(page.body.includes('name="step" value="template"'), 'done Template step still renders the apply form');
  assert.ok(page.body.includes('Re-apply template'), 'template control is labeled as re-apply once done');
});
