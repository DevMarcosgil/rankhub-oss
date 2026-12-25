// test/office.routes.db.test.js — Office v1 over real HTTP in BOTH shells: Classic
// /office/documents + /office/document and ROS /ros/office + /ros/office/document, over the one
// store. Pattern follows test/concierge.referrals.ros.test.js. Run it alone with your own
// TEST_DATABASE_URL (repo AGENTS.md rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { setView } = await import('../src/ui/library.js');
const O = await import('../src/office/documents.js');

let app, owner;
before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const account = await createWorkspaceWithOwner({ email: 'office-http@example.org', password: 'temporary1!test', workspaceName: 'OfficeHttp', plan: 'internal' });
  await setWorkspaceApps(account.workspaceId, APP_KEYS);
  const project = await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')", [account.workspaceId, 'OfficeHttp']);
  await setView(account.workspaceId, account.userId, 'app');
  owner = { uid: account.userId, wid: account.workspaceId, project: project.insertId };
});
after(async () => { await app?.close(); await closePool(); });
const form = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
const browser = () => createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: owner.uid, wid: owner.wid, sv: 0, exp: Date.now() + 3600000 }) });
const scope = () => ({ workspaceId: owner.wid, projectId: owner.project, userId: owner.uid });

test('ROS: library lists, editor saves through the form, view renders, delete archives', async () => {
  const made = await O.createDocument(scope(), { title: 'ROS letter', content: '# Hi\n\nFrom the test.' });
  const b = browser();
  let r = await b.get(`/ros/office?project=${owner.project}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /ROS letter/);
  r = await b.get(`/ros/office/document?project=${owner.project}&id=${made.id}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /office-doc-editor/, 'Docs editor mount on the ROS editor page');
  assert.match(r.body, /vditor/, 'vendored editor assets on the ROS editor page');
  r = await b.post(`/ros/office/document?project=${owner.project}`, form({ action: 'save', id: made.id, title: 'ROS letter v2', content: '## Updated', job_id: '', contact_id: '' }));
  assert.equal(r.statusCode, 303);
  const saved = await O.readDocument(scope(), made.id);
  assert.equal(saved.title, 'ROS letter v2');
  r = await b.get(`/ros/office/document-view?project=${owner.project}&id=${made.id}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /office-sheet/);
  r = await b.post(`/ros/office?project=${owner.project}`, form({ action: 'delete', id: made.id }));
  assert.equal(r.statusCode, 303);
  await assert.rejects(() => O.readDocument(scope(), made.id), /not found/i);
});

test('ROS: create from the library form lands in the editor; wrong project is a 404', async () => {
  const b = browser();
  const r = await b.post(`/ros/office?project=${owner.project}`, form({ action: 'create', title: 'Made in ROS' }));
  assert.equal(r.statusCode, 303);
  assert.match(r.headers.location || '', /\/ros\/office\/document\?/);
  const bad = await b.get(`/ros/office?project=999999`);
  assert.equal(bad.statusCode, 404);
});

test('Classic: library + editor pages render the same records', async () => {
  const made = await O.createDocument(scope(), { title: 'Classic letter', content: 'Plain body' });
  const b = browser();
  let r = await b.get(`/office/documents?project=${owner.project}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Classic letter/);
  r = await b.get(`/office/document?project=${owner.project}&id=${made.id}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /office-doc-editor/);
  r = await b.get(`/office/document-view?project=${owner.project}&id=${made.id}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /office-sheet/);
});
