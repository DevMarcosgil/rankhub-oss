// Job page: an "Edit job" button in the job header jumps to the Overview edit form (details and Repair Price),
// which now sits first on Overview and opens on arrival. A login without jobs.edit never sees the button.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const fstore = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

async function world(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['field'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Jobs', `${email.split('@')[0]}.example`])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { s: { workspaceId, projectId, userId }, projectId, b };
}

test('the job header links to the Overview edit form, which comes first and opens with editjob=1', async () => {
  const t = await world('editjob@example.com');
  const job = await fstore.createJobTx(t.s, { customer_name: 'Ann Lee' });
  const href = `/field/job?project=${t.projectId}&job=${job.id}&tab=overview&editjob=1#job-edit`;

  // From another tab the button is still in the header and points at the open form.
  const other = await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=costing`);
  assert.equal(other.statusCode, 200, other.body);
  assert.ok(other.body.includes(`href="${href.replace(/&/g, '&amp;')}"`) || other.body.includes(`href="${href}"`), 'Edit job button in the header');

  const closed = (await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=overview`)).body;
  assert.match(closed, /<details class="panel field-job-edit" id="job-edit" >/, 'closed by default');
  assert.ok(closed.indexOf('id="job-edit"') < closed.indexOf('id="job-location"'), 'edit form sits above the location panel');
  assert.match(closed, /name="price"/, 'owner can change the Repair Price there');

  const open = (await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=overview&editjob=1`)).body;
  assert.match(open, /<details class="panel field-job-edit" id="job-edit" open>/, 'editjob=1 opens it');
});
