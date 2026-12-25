// test/field.proposal-job-picker.db.test.js — Roofr L3 (RX-w3-14): the New proposal job picker.
// Server-side job search (job number, customer, address; 2+ characters, 20 rows, this workspace and project only) and the
// inline "New job" that runs through the board's create path (field.createJobTx). Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const picker = await import('../src/field/job-picker.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function member(t, perms, email) {
  const uid = Number((await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member'])).insertId);
  const role = Number((await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, `Role ${email}`, JSON.stringify(perms)])).insertId);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  return createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
}
const search = (t, b, text) => b.get(`/field/proposals?format=json&project=${t.projectId}&job_search=${encodeURIComponent(text)}`);
const makeJob = (t, customer_name, extra = {}) => field.createJobTx(t.scope, { customer_name, ...extra });
const jobCount = async (t) => Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE workspace_id=?', [t.workspaceId])).n);

test('search finds a job outside the 20 most recent by customer, job number and address; never another workspace', async () => {
  const t = await tenant('picker-a@example.com');
  const other = await tenant('picker-b@example.com');
  const old = await makeJob(t, 'Zelda Unique', { address: '77 Quarry Rd, Berea KY' });
  await makeJob(other, 'Zelda Unique', { address: '77 Quarry Rd, Berea KY' }); // same names in another workspace
  for (let i = 1; i <= 25; i++) await makeJob(t, `Filler Customer ${i}`);
  await q('UPDATE field_jobs SET updated_at = NOW() - INTERVAL 1 DAY WHERE id=?', [old.id]);
  const rows = async (text) => { const r = await search(t, t.b, text); assert.equal(r.statusCode, 200, r.body); return r.json().extra.job_matches; };
  const byName = await rows('Unique');
  assert.deepEqual(byName.map(j => j.id), [Number(old.id)], 'found by customer, only this workspace');
  assert.equal((await rows('quarry'))[0].id, Number(old.id), 'by address');
  assert.equal((await rows(old.job_code))[0].id, Number(old.id), 'by job number');
  assert.equal((await rows('Filler')).length, 20, 'capped at 20');
  assert.deepEqual(await rows('Z'), [], 'one character searches nothing');
  assert.deepEqual(await rows('  '), []);
  assert.deepEqual(await rows('%_'), [], 'LIKE wildcards are literal');
  assert.deepEqual(Object.keys(byName[0]).sort(), ['address', 'customer_name', 'id', 'job_code', 'status'], 'no money in a row');
  const theirs = await picker.searchJobsForPicker(other.scope, 'Unique');
  assert.equal(theirs.length, 1); assert.notEqual(theirs[0].id, Number(old.id), 'the other workspace sees only its own job');
});

test('archived jobs are not offered', async () => {
  const t = await tenant('picker-c@example.com');
  const gone = await makeJob(t, 'Archie Gone');
  await makeJob(t, 'Archie Kept');
  await q('UPDATE field_jobs SET archived_at=NOW() WHERE id=?', [gone.id]);
  assert.deepEqual((await picker.searchJobsForPicker(t.scope, 'Archie')).map(j => j.customer_name), ['Archie Kept']);
});

test('inline New job goes through the board create path and returns the new id; a price is never taken', async () => {
  const t = await tenant('picker-d@example.com');
  const r = await t.b.post(`/field/proposals?format=json&project=${t.projectId}`, { action: 'create-job', customer_name: 'Pia Newcomer', customer_phone: '859-555-0100', address: '5 Test Way, Richmond KY', price: '9999' });
  assert.equal(r.statusCode, 200, r.body);
  const out = r.json().result;
  const row = await one('SELECT * FROM field_jobs WHERE id=?', [out.id]);
  assert.ok(row, 'the job row exists'); assert.equal(row.workspace_id, t.workspaceId); assert.equal(row.project_id, t.projectId);
  assert.equal(out.job_code, row.job_code);
  assert.match(row.job_code, /Newcomer$/, 'allocated by the same job-number routine as the board');
  assert.equal(row.price_cents, null, 'the picker form cannot set a price');
  assert.ok(row.status, 'the default workflow status, as the board does');
  const contact = await one('SELECT name FROM crm_contacts WHERE id=?', [row.contact_id]);
  assert.equal(contact.name, 'Pia Newcomer');
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND kind='new_job'", [out.id]), 'the Job Log line the board create writes');
  const found = await picker.searchJobsForPicker(t.scope, 'Newcomer');
  assert.equal(found[0].id, out.id, 'and it can be picked right away');
  const bad = await t.b.post(`/field/proposals?format=json&project=${t.projectId}`, { action: 'create-job', customer_name: '   ' });
  assert.equal(bad.statusCode, 400, bad.body);
});

test('inline New job needs jobs.edit (POST refused, button hidden); the search needs money.edit', async () => {
  const t = await tenant('picker-e@example.com');
  const seller = await member(t, ['jobs.view', 'money.view', 'money.edit'], 'seller@example.com'); // proposals yes, jobs.edit no
  const lead = await member(t, ['jobs.view', 'jobs.edit', 'money.view', 'money.edit'], 'lead@example.com');
  const viewer = await member(t, ['jobs.view', 'jobs.edit', 'money.view'], 'viewer@example.com');
  const before = await jobCount(t);
  const refused = await seller.post(`/field/proposals?format=json&project=${t.projectId}`, { action: 'create-job', customer_name: 'Nope Nobody' });
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal(await jobCount(t), before, 'nothing was created');
  const page = async (b) => (await b.get(`/field/proposals?project=${t.projectId}`)).body;
  assert.ok(!(await page(seller)).includes('id="job-new-btn"'), 'no New job button without jobs.edit');
  assert.ok((await page(lead)).includes('id="job-new-btn"'), 'the button shows with jobs.edit');
  assert.ok((await page(lead)).includes('field-proposal-job-picker.js'));
  const made = await lead.post(`/field/proposals?format=json&project=${t.projectId}`, { action: 'create-job', customer_name: 'Yes Person' });
  assert.equal(made.statusCode, 200, made.body);
  assert.equal((await search(t, seller, 'Yes')).statusCode, 200, 'a seller (money.edit) can search');
  const noEdit = await search(t, viewer, 'Yes');
  assert.equal(noEdit.statusCode, 403, 'money.view alone cannot search for a proposal job');
  assert.ok(!noEdit.body.includes('Yes Person'));
});
