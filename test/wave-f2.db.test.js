// test/wave-f2.db.test.js — Wave F2 parity residuals (2026-12-19): (1) the /ros/twin 301
// dropped the query string (?project=), landing on a project-less error; (2) Classic job
// Overview + Notes & activity (thread) tabs did not surface the job's notebook notes even
// though the ROS job hub and the CRM contact feed read the same notebook; (3) the Notes app
// stayed behind a stale 'notes-save' ship gate in the app registry, so it was invisible in
// the ROS library, the Capture strip, app search and the shelf. Run alone with its own
// TEST_DATABASE_URL (repo rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { APP_KEYS, setWorkspaceApps } = await import('../src/entitlements.js');
const { q, one, closePool } = await import('../src/db.js');
const fieldStore = await import('../src/field/store.js');
const { nativeNotes } = await import('../src/integrations/rankhub-notes.js');
const { resolveRosRedirect } = await import('../src/ros/d4.js');
const { appById, isVisible, captureApps } = await import('../src/ui/app-registry.js');
const { libraryModel } = await import('../src/ui/library.js');

let app, browser, owner, projectId, jobId;
before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  owner = await createWorkspaceWithOwner({ email: 'f2@example.com', password: 'longenough123', workspaceName: 'F2 fixture' });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'F2 Biz', 'f2.example'])).insertId);
  const scope = { workspaceId: owner.workspaceId, projectId, userId: owner.userId, role: 'owner' };
  const job = await fieldStore.createJobTx(scope, {
    customer_name: 'Dana Sample', customer_phone: '859-555-0142',
    address: '808 Barnwood Dr', description: 'Flat roof repair', price: '1000.00', status: 'Needs Bid',
  });
  jobId = Number(job.id);
  const made = await nativeNotes({
    workspaceId: owner.workspaceId, userId: owner.userId, projectId, jobId, method: 'POST',
    input: { request_id: '11111111-2222-4333-8444-555555555555', title: 'Access note', body: 'Gate code on the side door.' },
  });
  assert.equal(made.status, 201);
  app = await buildApp({ logger: false });
  const session = signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  browser = createBrowser(app, { cookie: 'rh_session=' + session });
  await browser.get('/login');
});
after(async () => { await app?.close(); await closePool(); });

test('F2-1: the twin redirect preserves the query string (unit)', () => {
  assert.equal(resolveRosRedirect('/ros/twin', { project: '22' }), '/ros/grow/twin?project=22');
  assert.equal(resolveRosRedirect('/ros/twin', {}), '/ros/grow/twin');
  // A param the canonical target already pins keeps the target's value.
  assert.equal(resolveRosRedirect('/field/claim-totals', { project: '22', tab: 'other' }), '/field/claim?tab=totals&project=22');
});

test('F2-1: GET /ros/twin?project=<id> 301s to the Twin studio with the project intact (HTTP)', async () => {
  const res = await browser.get(`/ros/twin?project=${projectId}`);
  assert.equal(res.statusCode, 301);
  assert.equal(res.headers.location, `/ros/grow/twin?project=${projectId}`);
});

test('F2-2: the Classic job Overview surfaces the job notebook notes', async () => {
  const res = await browser.get(`/field/job?project=${projectId}&job=${jobId}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Access note/, 'notebook note title on the Overview');
  assert.match(res.body, /Gate code on the side door/, 'notebook note body on the Overview');
});

test('F2-2: the Classic job Notes & activity thread includes the job notebook notes', async () => {
  const res = await browser.get(`/field/job?project=${projectId}&job=${jobId}&tab=thread`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Gate code on the side door/, 'notebook note body in the thread');
});

test('F2-3: the Notes app is ungated and findable in the library model + Capture strip', () => {
  const notes = appById('notes');
  assert.ok(notes, 'Notes app registered');
  assert.equal(notes.gated, null);
  assert.equal(isVisible(notes), true);
  const model = libraryModel({ prefs: null, entitledApps: null });
  assert.ok(model.allApps.some((a) => a.id === 'notes'), 'Notes in the library all-apps (search) list');
  assert.ok(captureApps().some((a) => a.id === 'notes'), 'Notes in the Capture strip');
  const office = model.categories.find((c) => c.id === 'office');
  assert.ok(office && office.apps.some((a) => a.id === 'notes'), 'Notes in the Office category');
});
