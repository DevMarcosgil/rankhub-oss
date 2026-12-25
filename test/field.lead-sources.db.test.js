// test/field.lead-sources.db.test.js — Roofr L5 RX-w1-17: a job's Lead Source from the project's managed lead-source list.
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_leadsrc node --test test/field.lead-sources.db.test.js. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const ls = await import('../src/field/lead-sources.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function plainMember(t, email) {
  const uid = Number((await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member'])).insertId);
  return createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
}
const names = async (t) => (await q('SELECT name FROM crm_lead_sources WHERE workspace_id=? AND project_id=? ORDER BY position', [t.workspaceId, t.projectId])).map(r => r.name);
const seed = (t, b = t.b) => b.post(`/crm/contacts?format=json&project=${t.projectId}`, { action: 'seed-sources' });
const jobPage = (t, job) => t.b.get(`/field/job?project=${t.projectId}&job=${job.id}`);
const board = async (t, extra = '') => { const r = await t.b.get(`/field/board?format=json&project=${t.projectId}${extra}`); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().extra; };

test('nothing is added by itself; the button adds the 14 standard sources once, owner/admin only, this project only', async () => {
  const t = await tenant('ls-a@example.com'); const other = await tenant('ls-b@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Pat Fixture' });
  assert.equal((await jobPage(t, job)).statusCode, 200);
  await board(t);
  assert.deepEqual(await names(t), [], 'opening the job and the board adds nothing');
  assert.equal(await ls.listIsEmpty(t.scope), true);
  const member = await plainMember(t, 'ls-member@example.com');
  const denied = await seed(t, member);
  assert.equal(denied.statusCode, 403, 'a member is refused'); assert.deepEqual(await names(t), []);
  const r = await seed(t); assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.deepEqual(await names(t), ls.STANDARD_SOURCES);
  assert.equal((await seed(t)).statusCode, 200);
  assert.equal((await names(t)).length, 14, 'a second click adds nothing');
  assert.deepEqual(await names(other), [], 'the other workspace is untouched');
  assert.deepEqual(await ls.managedNames(other.scope), []);
});

test('a list that has any source (even a hidden one) is not seeded over', async () => {
  const t = await tenant('ls-c@example.com');
  await q('INSERT INTO crm_lead_sources (workspace_id, project_id, name, archived_at) VALUES (?,?,?,NOW())', [t.workspaceId, t.projectId, 'Old']);
  assert.equal((await seed(t)).statusCode, 200);
  assert.deepEqual(await names(t), ['Old']);
});

test('the job page offers the managed names, links to Manage all sources and keeps an off-list value as typed', async () => {
  const t = await tenant('ls-d@example.com'); const other = await tenant('ls-e@example.com');
  await q('INSERT INTO crm_lead_sources (workspace_id, project_id, name, position) VALUES (?,?,?,0),(?,?,?,1)', [t.workspaceId, t.projectId, 'Referral', t.workspaceId, t.projectId, 'Yard sign']);
  await q('INSERT INTO crm_lead_sources (workspace_id, project_id, name, archived_at) VALUES (?,?,?,NOW())', [t.workspaceId, t.projectId, 'Hidden source']);
  await q('INSERT INTO crm_lead_sources (workspace_id, project_id, name) VALUES (?,?,?)', [other.workspaceId, other.projectId, 'Other tenant source']);
  const job = await field.createJobTx(t.scope, { customer_name: 'Pat Fixture', lead_source: 'Neighbor <b>' });
  const j = await t.b.get(`/field/job?format=json&project=${t.projectId}&job=${job.id}`); assert.equal(j.statusCode, 200);
  const x = j.json().extra;
  assert.deepEqual(x.lead_source_options, ['Referral', 'Yard sign']);
  assert.equal(x.lead_source_manage, `/crm/contacts?project=${t.projectId}&open=sources`);
  const html = (await jobPage(t, job)).body;
  assert.match(html, /data-manage-lead-sources/); assert.match(html, /Manage all sources/);
  assert.match(html, /<option value="Yard sign">/);
  assert.ok(!/Hidden source/.test(html)); assert.ok(!/Other tenant source/.test(html));
  assert.ok(html.includes('value="Neighbor &lt;b&gt;"'), 'an off-list value stays in the box, escaped');
  assert.ok(!html.includes('Neighbor <b>'));
  const rev = Number((await q('SELECT revision FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [job.id, t.workspaceId, t.projectId]))[0].revision);
  await field.updateJob(t.scope, { job_id: job.id, revision: rev, lead_source: 'Billboard' });
  assert.equal((await q('SELECT lead_source FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [job.id, t.workspaceId, t.projectId]))[0].lead_source, 'Billboard', 'stored as text, off-list kept');
});

test('board filter: Unassigned and a named source, with the list merged into the filter choices', async () => {
  const t = await tenant('ls-f@example.com'); const other = await tenant('ls-g@example.com');
  await q('INSERT INTO crm_lead_sources (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Referral']);
  const a = await field.createJobTx(t.scope, { customer_name: 'A Fixture' });
  const b = await field.createJobTx(t.scope, { customer_name: 'B Fixture', lead_source: 'Referral' });
  const c = await field.createJobTx(t.scope, { customer_name: 'C Fixture', lead_source: 'Neighbor' });
  await field.createJobTx(other.scope, { customer_name: 'Other Fixture' });
  const ids = x => x.jobs.map(j => Number(j.id)).sort((p, r) => p - r);
  const un = await board(t, '&lead_source=__none');
  assert.deepEqual(ids(un), [Number(a.id)]);
  assert.deepEqual(ids(await board(t, '&lead_source=Referral')), [Number(b.id)]);
  assert.deepEqual(ids(await board(t, '&lead_source=Neighbor')), [Number(c.id)]);
  assert.deepEqual(un.lead_sources, ['Referral', 'Neighbor'], 'the list first, then values jobs carry');
  assert.equal(un.unassigned_key, '__none');
  assert.equal(un.lead_source_manage, `/crm/contacts?project=${t.projectId}&open=sources`);
});
