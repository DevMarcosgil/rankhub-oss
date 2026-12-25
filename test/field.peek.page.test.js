// The Peek panel is filled from the Job page JSON. This checks that JSON still carries the Repair Description
// and the money gate, and that renderPeek of that live payload shows the scope and hides money without money.view.
// Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const { renderPeek } = await import('../public/field-peek.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Demo Roofing', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const scope = { workspaceId, projectId, userId };
  return { workspaceId, userId, projectId, scope, b };
}
async function member(t, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const b = createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.workspaceId)}` });
  return { userId: r.insertId, b, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: r.insertId } };
}

test('the board serves the peek panel, and the job JSON fills it with the scope and money', async () => {
  const t = await tenant('owner@example.com');
  const job = await field.createJobTx(t.scope, {
    customer_name: 'Ada Example', customer_phone: '859-555-0100', customer_email: 'ada@example.test',
    address: '100 Demo Lane, Richmond, KY', type: 'Reroof', description: 'Tear off and replace the main roof.',
    price: '14200', sales_rep: 'Sam Seller', crew: 'Crew North', lead_source: 'Google LSA', squares: '28',
    date_sales: '2026-04-02', date_build_start: '2026-04-15', status: 'Scheduled',
  });
  await field.addNote(t.scope, { job_id: job.id, said: 'Meet the homeowner at the driveway.', next_action: 'Confirm the dumpster' });
  await field.addCost(t.scope, { job_id: job.id, materials: '800' });
  const html = await t.b.get(`/field/board?project=${t.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /field-peek\.js/);
  assert.match(html.body, /class="btn-ghost field-peek"/);
  assert.match(html.body, /name="description"/);
  const res = await t.b.get(`/field/job?format=json&project=${t.projectId}&job=${job.id}`);
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.extra.record.job.description, 'Tear off and replace the main roof.');
  assert.equal(body.extra.money_hidden, undefined);
  const peek = renderPeek(body, `/field/job?project=${t.projectId}&job=${job.id}`);
  assert.match(peek, /Scope of work/);
  assert.match(peek, /Tear off and replace the main roof\./);
  assert.match(peek, /href="tel:8595550100"/);
  assert.match(peek, /href="mailto:ada@example\.test"/);
  assert.match(peek, /100 Demo Lane, Richmond, KY/);
  assert.match(peek, /Sam Seller/);
  assert.match(peek, /Crew North/);
  assert.match(peek, /Google LSA/);
  assert.match(peek, />Sold</);
  assert.match(peek, />Scheduled</);
  assert.match(peek, /\$14,200\.00/);
  assert.match(peek, /\$800\.00/);
  assert.match(peek, /Balance owed/);
  assert.match(peek, /Meet the homeowner at the driveway\./);
  assert.match(peek, /Open job/);
  const edit = await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}`);
  assert.match(edit.body, /name="description"/);
  assert.match(edit.body, /Tear off and replace the main roof\./);
});

test('a role without money.view gets a peek with the scope and no amounts', async () => {
  const t = await tenant('owner@example.com');
  const job = await field.createJobTx(t.scope, {
    customer_name: 'Bo Example', description: 'Quoted $500 for a leak check.', price: '500', status: 'Sold',
  });
  await field.addNote(t.scope, { job_id: job.id, said: 'Deposit was $100.' });
  const look = await team.createRole(t.scope, { name: 'Look', permissions: ['jobs.view'] });
  const m = await member(t, 'look@example.com');
  await team.setUserRole(t.scope, { user_id: m.userId, role_id: look.id });
  const res = await m.b.get(`/field/job?format=json&project=${t.projectId}&job=${job.id}`);
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.extra.money_hidden, true);
  assert.equal(body.extra.record.job.price_cents, null);
  assert.equal(body.extra.record.totals, null);
  const peek = renderPeek(body, `/field/job?project=${t.projectId}&job=${job.id}`);
  assert.match(peek, /Scope of work/);
  assert.match(peek, /Quoted \$\*\*\* for a leak check\./);
  assert.match(peek, /Deposit was \$\*\*\*/);
  assert.doesNotMatch(peek, /\$\d|500|100\.00|Money|Balance owed/);
  assert.match(peek, /Bo Example/);
  assert.match(peek, /Open job/);
});
