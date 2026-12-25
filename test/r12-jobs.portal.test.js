// test/r12-jobs.portal.test.js — round 12 track 2, BQ-22: the customer portal per job (/share/portal/<32 hex>).
// Logged out it renders status, sent/signed proposals (/p links), issued invoices (/d links), customer documents and
// photos already in a live share link; never amounts, costs, notes, the Job Log or an unshared photo. A revoked token,
// a draft-only job and another workspace's token behave as documented. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const files = await import('../src/field/files.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const act = (tool, payload) => b.post(`/field/${tool}?format=json&project=${projectId}`, payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, act, must };
}
let n = 0;
async function tenant(name = 'WS portal') {
  n++;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${n}@example.com`, password: 'longenough123', workspaceName: name });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `portal${n}.example`]);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, ...client(userId, workspaceId, p.insertId) };
}
const tok = () => crypto.randomBytes(16).toString('hex');
const pub = (url, headers = {}) => app.inject({ method: 'GET', url, headers });

async function fixture(t) {
  const job = await t.must('board', { action: 'create', customer_name: 'Cora Customer', address: '77 Secret Lane, Richmond, KY', price: '12345.67' });
  const j = await one('SELECT contact_id FROM field_jobs WHERE id=?', [job.id]);
  await t.must('job', { action: 'add-note', job_id: job.id, said: 'INTERNAL gate code 4411' });
  await t.must('job', { action: 'add-cost', job_id: job.id, materials: '4321.09', materials_text: 'Shingles' });
  const shared = (await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, created_by, thumb, taken_at) VALUES (?,?,?,?,?,?,?,NOW())', [t.workspaceId, t.projectId, job.id, crypto.randomUUID(), 'after', t.userId, Buffer.from([0xff, 0xd8, 0xff, 0xd9])])).insertId;
  const unshared = (await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, created_by, thumb, taken_at) VALUES (?,?,?,?,?,?,?,NOW())', [t.workspaceId, t.projectId, job.id, crypto.randomUUID(), 'before', t.userId, Buffer.from([0xff, 0xd8, 0xff, 0xd9])])).insertId;
  await t.must('photo', { action: 'share', id: shared });
  const invTok = tok(); const draftTok = tok(); const propTok = tok();
  const invDoc = (await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, public_token, total_cents, field_job_id, issue_date) VALUES (?,?,'invoice','INV-0042','issued',?,?,999900,?,'2026-10-01')", [t.workspaceId, t.projectId, j.contact_id, invTok, job.id])).insertId;
  const draftDoc = (await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, public_token, total_cents, field_job_id) VALUES (?,?,'invoice','INV-0043','draft',?,?,111100,?)", [t.workspaceId, t.projectId, j.contact_id, draftTok, job.id])).insertId;
  const pd = await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, public_token, total_cents) VALUES (?,?,'proposal','PR-0007','sent',?,?,1234567)", [t.workspaceId, t.projectId, j.contact_id, propTok]);
  await q("INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, options, status, sent_at) VALUES (?,?,?,?,'[]','sent',NOW())", [t.workspaceId, t.projectId, pd.insertId, job.id]);
  const bytes = Buffer.from('Warranty text for the customer');
  const key = (await files.putBytes(t.scope, bytes)).storage_key;
  const custDoc = (await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,?,?,?,?,'customer')", [t.workspaceId, t.projectId, job.id, 'Warranty.txt', 'text/plain', bytes.length, files.sha256(bytes), key])).insertId;
  const teamDoc = (await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,?,?,?,?,'team')", [t.workspaceId, t.projectId, job.id, 'Internal-costs.txt', 'text/plain', bytes.length, files.sha256(bytes), key])).insertId;
  return { job, shared, unshared, invTok, draftTok, propTok, invDoc, draftDoc, propDoc: pd.insertId, custDoc, teamDoc };
}

test('BQ-22: the portal renders logged out with only customer-safe content; revoke = 404; other workspaces never cross', async () => {
  const t = await tenant();
  const f = await fixture(t);
  const made = await t.must('job', { action: 'portal-create', job_id: f.job.id });
  assert.match(made.token, /^[a-f0-9]{32}$/);
  const url = `/share/portal/${made.token}`;
  const overview = (await t.b.get(`/field/job?project=${t.projectId}&job=${f.job.id}`)).body;
  assert.ok(!overview.includes(url), 'the job page holds no working address: the link is hashed (migration 253)');
  assert.ok(overview.includes(made.token.slice(-6)), 'it shows the last six characters');

  const html = await pub(url);
  assert.equal(html.statusCode, 200, html.body);
  const j = await pub(url, { accept: 'application/json' });
  assert.equal(j.statusCode, 200);
  const vm = j.json();
  assert.deepEqual(vm.proposals.map(p => [p.number, p.url]), [['PR-0007', `${url}/open/${f.propDoc}`]]);
  assert.deepEqual(vm.invoices.map(d => [d.number, d.url]), [['INV-0042', `${url}/open/${f.invDoc}`]], 'issued invoices only, never a draft');
  // Opening a listed document makes a link for the visit (hashed at rest) and redirects to it; a draft or an unlisted id is a 404.
  const openP = await pub(`${url}/open/${f.propDoc}`); assert.equal(openP.statusCode, 303); assert.match(openP.headers.location, /^\/p\/[a-f0-9]{32}$/);
  assert.equal((await pub(openP.headers.location, { accept: 'application/json' })).statusCode, 200);
  const openI = await pub(`${url}/open/${f.invDoc}`); assert.equal(openI.statusCode, 303); assert.match(openI.headers.location, /^\/d\/[a-f0-9]{32}$/);
  assert.equal((await pub(`${url}/open/${f.draftDoc}`)).statusCode, 404, 'a draft invoice is not listed');
  assert.equal((await pub(`/share/portal/${'a'.repeat(32)}/open/${f.invDoc}`)).statusCode, 404);
  assert.deepEqual(vm.documents.map(d => d.name), ['Warranty.txt']);
  assert.deepEqual(vm.photos.map(p => p.id), [f.shared]);
  for (const body of [html.body, j.body]) {
    for (const secret of ['12,345', '4,321', '9,999', '999900', '1234567', 'INTERNAL', 'gate code', 'Secret Lane', 'Cora', 'Internal-costs', 'INV-0043', f.draftTok, `/thumb/${f.unshared}`, 'Shingles']) {
      assert.ok(!body.includes(secret), `portal must not carry "${secret}"`);
    }
    assert.ok(!/\$\s?\d/.test(body), 'no amounts');
  }
  // Thumbs and documents: only what the page lists.
  assert.equal((await pub(`${url}/thumb/${f.shared}`)).statusCode, 200);
  assert.equal((await pub(`${url}/thumb/${f.unshared}`)).statusCode, 404);
  const doc = await pub(`${url}/doc/${f.custDoc}`);
  assert.equal(doc.statusCode, 200);
  assert.equal(doc.body, 'Warranty text for the customer');
  assert.match(doc.headers['content-disposition'], /attachment/);
  assert.equal((await pub(`${url}/doc/${f.teamDoc}`)).statusCode, 404);

  // A new link turns the old one off; turning off = 404 everywhere.
  const again = await t.must('job', { action: 'portal-create', job_id: f.job.id });
  assert.equal((await pub(url)).statusCode, 404);
  assert.equal((await pub(`/share/portal/${again.token}`)).statusCode, 200);
  await t.must('job', { action: 'portal-revoke', job_id: f.job.id });
  assert.equal((await pub(`/share/portal/${again.token}`)).statusCode, 404);
  assert.equal((await pub(`/share/portal/${again.token}/thumb/${f.shared}`)).statusCode, 404);
  assert.equal((await pub('/share/portal/not-a-token')).statusCode, 404);
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Customer portal%'", [f.job.id]);
  assert.equal(log.length, 3);

  // Another workspace: cannot make or revoke a link on this job; its own token never shows this job's records.
  const other = await tenant('WS other');
  assert.equal((await other.act('job', { action: 'portal-create', job_id: f.job.id })).statusCode, 404);
  const oj = await other.must('board', { action: 'create', customer_name: 'Ozzy Other', address: '1 Elsewhere' });
  const ot = await other.must('job', { action: 'portal-create', job_id: oj.id });
  const ov = (await pub(`/share/portal/${ot.token}`, { accept: 'application/json' })).json();
  assert.deepEqual([ov.proposals.length, ov.invoices.length, ov.documents.length, ov.photos.length], [0, 0, 0, 0]);
  assert.equal((await pub(`/share/portal/${ot.token}/thumb/${f.shared}`)).statusCode, 404);
  assert.equal((await pub(`/share/portal/${ot.token}/doc/${f.custDoc}`)).statusCode, 404);
});

test('BQ-22: jobs.edit makes the link; a jobs.view-only or assigned-only login cannot', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Rae Role', address: '5 Fake St' });
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'view@example.com', hashPassword('longenough123'), 'Viewer', 'member']);
  const role = await team.createRole(t.scope, { name: 'Viewer', permissions: ['jobs.view'] });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  const viewer = client(u.insertId, t.workspaceId, t.projectId);
  assert.equal((await viewer.act('job', { action: 'portal-create', job_id: job.id })).statusCode, 403);
  assert.ok(!(await viewer.b.get(`/field/job?project=${t.projectId}&job=${job.id}`)).body.includes('Make portal link'));
  const c = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Crew', 'member']);
  const crewRole = await team.createRole(t.scope, { name: 'Crew editor', permissions: ['jobs.view', 'jobs.edit', 'money.view', 'jobs.assigned_only'] }); // money.view so the 404 is the assigned-only probe
  await team.setUserRole(t.scope, { user_id: c.insertId, role_id: crewRole.id });
  const crew = client(c.insertId, t.workspaceId, t.projectId);
  assert.equal((await crew.act('job', { action: 'portal-create', job_id: job.id })).statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_portal_links')).n), 0);
});

// PR #128 review (BQ-22 permissions): the portal lists invoices (/d) and priced proposals (/p), so making, turning off
// and seeing the link need money.view as well as jobs.edit; the documents section rides on the maker's documents.view
// (omitted otherwise, and /doc/<id> serves only what the page lists). Probes with the default Crew / Crew lead roles
// and custom roles. Fixture names are fake.
async function member(t, email, permissions, name) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), name, 'member']);
  const existing = await one('SELECT id FROM field_roles WHERE workspace_id=? AND name=?', [t.workspaceId, name]);
  const roleId = existing ? existing.id : (await team.createRole(t.scope, { name, permissions })).id;
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: roleId });
  return { id: u.insertId, roleId, ...client(u.insertId, t.workspaceId, t.projectId) };
}
const page = (c, t, jobId) => c.b.get(`/field/job?project=${t.projectId}&job=${jobId}`).then(r => r.body);
const vmOf = async token => (await pub(`/share/portal/${token}`, { accept: 'application/json' })).json();

test('BQ-22 permissions: Crew and a jobs.edit role without money.view cannot make, turn off or see the portal link', async () => {
  const t = await tenant();
  const f = await fixture(t);
  await team.seedDefaultRoles(t.scope);
  const crew = await member(t, 'crew@example.com', null, 'Crew');
  await t.must('job', { action: 'assign', job_id: f.job.id, user_id: crew.id, role_label: 'crew' });
  const editor = await member(t, 'editor@example.com', ['jobs.view', 'jobs.edit', 'documents.view'], 'Editor without money');
  const owned = await t.must('job', { action: 'portal-create', job_id: f.job.id });
  for (const [who, c] of [['Crew', crew], ['jobs.edit without money.view', editor]]) {
    const made = await c.act('job', { action: 'portal-create', job_id: f.job.id });
    assert.equal(made.statusCode, 403, `${who}: portal-create ${made.body.slice(0, 200)}`);
    assert.match(made.body, /money\.view|jobs\.edit/);
    assert.equal((await c.act('job', { action: 'portal-revoke', job_id: f.job.id })).statusCode, 403, `${who}: portal-revoke`);
    const body = await page(c, t, f.job.id);
    assert.ok(!body.includes('id="job-portal"'), `${who}: no Customer portal panel`);
    assert.ok(!body.includes(owned.token) && !body.includes(owned.token.slice(-6)), `${who}: never sees the live link`);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_portal_links WHERE revoked_at IS NULL')).n), 1, 'the owner link is untouched');
  assert.equal((await pub(`/share/portal/${owned.token}`)).statusCode, 200);
  assert.ok((await page(t, t, f.job.id)).includes(owned.token.slice(-6)), 'the owner still sees that a link is live (its last six characters)');
});

test('BQ-22 permissions: the documents section needs the maker’s documents.view; /doc serves only what the page lists', async () => {
  const t = await tenant();
  const f = await fixture(t);
  await team.seedDefaultRoles(t.scope);
  const lead = await member(t, 'lead@example.com', null, 'Crew lead');
  const leadLink = await lead.must('job', { action: 'portal-create', job_id: f.job.id });
  assert.ok((await page(lead, t, f.job.id)).includes(leadLink.token.slice(-6)), 'Crew lead (jobs.edit + money.view) sees the link');
  let vm = await vmOf(leadLink.token);
  assert.deepEqual(vm.documents.map(d => d.name), ['Warranty.txt'], 'Crew lead has documents.view');
  assert.equal((await pub(`/share/portal/${leadLink.token}/doc/${f.custDoc}`)).statusCode, 200);

  // The maker's role loses documents.view: the section goes and the download is a 404, while the link stays live.
  const noDocs = await team.createRole(t.scope, { name: 'Money editor', permissions: ['jobs.view', 'jobs.edit', 'money.view'] });
  await team.setUserRole(t.scope, { user_id: lead.id, role_id: noDocs.id });
  vm = await vmOf(leadLink.token);
  assert.ok(!('documents' in vm), 'no documents key without the maker’s documents.view');
  assert.deepEqual(vm.invoices.map(d => d.number), ['INV-0042'], 'the rest of the portal stays');
  const html = await pub(`/share/portal/${leadLink.token}`);
  assert.equal(html.statusCode, 200);
  assert.ok(!html.body.includes('<h2>Documents</h2>') && !html.body.includes('Warranty'), 'no documents section in the page');
  assert.equal((await pub(`/share/portal/${leadLink.token}/doc/${f.custDoc}`)).statusCode, 404);

  // A custom role without documents.view makes its own link: same result.
  const editor = await member(t, 'money@example.com', null, 'Money editor');
  const own = await editor.must('job', { action: 'portal-create', job_id: f.job.id });
  assert.ok(!('documents' in (await vmOf(own.token))));
  assert.equal((await pub(`/share/portal/${own.token}/doc/${f.custDoc}`)).statusCode, 404);

  // The owner's link: customer documents only; a team document, an archived one and another job's are 404.
  const ownerLink = await t.must('job', { action: 'portal-create', job_id: f.job.id });
  const base = `/share/portal/${ownerLink.token}`;
  assert.equal((await pub(`${base}/doc/${f.custDoc}`)).statusCode, 200);
  assert.equal((await pub(`${base}/doc/${f.teamDoc}`)).statusCode, 404);
  const other = await t.must('board', { action: 'create', customer_name: 'Otto Other', address: '2 Fake Rd' });
  const bytes = Buffer.from('other job');
  const key = (await files.putBytes(t.scope, bytes)).storage_key;
  const otherDoc = (await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,?,?,?,?,'customer')", [t.workspaceId, t.projectId, other.id, 'Other.txt', 'text/plain', bytes.length, files.sha256(bytes), key])).insertId;
  assert.equal((await pub(`${base}/doc/${otherDoc}`)).statusCode, 404);
  await q('UPDATE field_documents SET archived_at=NOW() WHERE id=?', [f.custDoc]);
  assert.deepEqual((await vmOf(ownerLink.token)).documents, []);
  assert.equal((await pub(`${base}/doc/${f.custDoc}`)).statusCode, 404);
});

test('BUG-015 x BQ-22/BQ-24: purging a job deletes its portal links (live and revoked) and unpins tasks from its photos', async () => {
  const t = await tenant();
  const f = await fixture(t);
  const old = await t.must('job', { action: 'portal-create', job_id: f.job.id });
  const live = await t.must('job', { action: 'portal-create', job_id: f.job.id }); // revokes `old`, leaving a revoked row
  assert.equal((await pub(`/share/portal/${live.token}`)).statusCode, 200);
  const { contact_id } = await one('SELECT contact_id FROM field_jobs WHERE id=?', [f.job.id]);
  const task = await q("INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, job_id, photo_id) VALUES (?,?,?,?,?,?)", [t.workspaceId, t.projectId, contact_id, 'Reseal pinned', f.job.id, f.shared]);
  await t.must('job', { action: 'trash', job_id: f.job.id });
  await t.must('trash', { action: 'purge', job_id: f.job.id });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_portal_links WHERE job_id=?', [f.job.id])).n), 0, 'no portal row names the purged job');
  for (const token of [old.token, live.token]) assert.equal((await pub(`/share/portal/${token}`)).statusCode, 404);
  const row = await one('SELECT job_id, photo_id FROM crm_tasks WHERE id=?', [task.insertId]);
  assert.ok(row, 'the task outlives the job');
  assert.deepEqual([row.job_id, row.photo_id], [null, null], 'detached from the job and unpinned from its deleted photo');
});
