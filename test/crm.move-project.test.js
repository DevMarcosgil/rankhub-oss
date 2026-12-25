// test/crm.move-project.test.js — "Move to project" (Marcos, 2026-11-25): an Instant Estimator lead and everything tied to it
// (contact, deals, jobs, submissions, tasks, Job Log, notes) moves to another project of the SAME workspace in one transaction.
// Manager (owner/admin) only, never across workspaces, one audit row per side, re-running is a no-op, a failure mid-way rolls
// everything back, and the preview (dry run) writes nothing. Names, emails and phones are fake fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const E = await import('../src/field/estimator.js');
const { ensurePipeline } = await import('../src/crm/store.js');
const boards = await import('../src/field/boards.js');
const MV = await import('../src/crm/move-project.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { MV.moveHooks.afterTable = null; MV.moveHooks.beforeWrite = null; await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/contacts?format=json&project=${projectId}${extra}`;
  return { b, act: (payload) => b.post(url(), payload), page: (extra = '') => b.get(`/crm/contacts?project=${projectId}${extra}`) };
}
let n = 0;
async function tenant() {
  n++;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `mvowner${n}@example.com`, password: 'longenough123', workspaceName: `WS move ${n}` });
  const a = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Realty', `mv-a-${n}.example`])).insertId;
  const b = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Roofing', `mv-b-${n}.example`])).insertId;
  const A = { workspaceId, projectId: a, userId }; const B = { workspaceId, projectId: b, userId };
  await boards.ensureWorkflows(B);
  const pipeB = await ensurePipeline(B);
  const stageB = await one('SELECT id FROM crm_stages WHERE pipeline_id=? ORDER BY position, id LIMIT 1', [pipeB]);
  const link = await E.createEstimator(A, { name: 'Website estimate' });
  const est = await E.estimatorByToken(link.token);
  return { workspaceId, userId, a, b, A, B, est, token: link.token, stageB: stageB.id, owner: client(userId, workspaceId, a) };
}
const lead = (over = {}) => ({ request_key: crypto.randomUUID(), name: 'Pat Lead', email: 'pat@example.com', phone: '859-555-0101', address: '10 Test Street, Richmond, KY', ...over });
async function seedLeads(t) {
  await E.submitEstimate(t.est, lead(), { geocode: false });
  await E.submitEstimate(t.est, lead({ name: 'Pat Lead', address: '10 Test Street Unit 2, Richmond, KY' }), { geocode: false }); // same email: the contact is reused
  await E.submitEstimate(t.est, lead({ name: 'Sam Other', email: 'sam@example.com', phone: '' }), { geocode: false });
  const subs = await q('SELECT * FROM field_estimator_submissions WHERE project_id=? ORDER BY id', [t.a]);
  assert.equal(subs.length, 3);
  assert.ok(subs.every((s) => s.contact_id && s.opportunity_id && s.job_id), 'each lead has a contact, a deal and a job');
  return subs;
}
async function addUser(t, role) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `mv${role}${++n}@example.com`, hashPassword('longenough123'), `${role} person`, role]);
  return { id: r.insertId, c: client(r.insertId, t.workspaceId, t.a) };
}
// Where every tied row lives, so a test can say "nothing changed" or "everything moved".
async function where(t) {
  const ids = (rows) => rows.map((r) => `${r.id}:${r.project_id}`).join(',');
  return {
    contacts: ids(await q('SELECT id, project_id FROM crm_contacts WHERE workspace_id=? ORDER BY id', [t.workspaceId])),
    deals: ids(await q('SELECT id, project_id FROM crm_opportunities WHERE workspace_id=? ORDER BY id', [t.workspaceId])),
    jobs: ids(await q('SELECT id, project_id FROM field_jobs WHERE workspace_id=? ORDER BY id', [t.workspaceId])),
    codes: await q('SELECT field_job_id, project_id, job_code FROM field_job_codes WHERE workspace_id=? ORDER BY field_job_id', [t.workspaceId]),
    sequences: await q('SELECT project_id, next_number FROM field_job_id_sequences WHERE workspace_id=? ORDER BY project_id', [t.workspaceId]),
    subs: ids(await q('SELECT id, project_id FROM field_estimator_submissions WHERE workspace_id=? ORDER BY id', [t.workspaceId])),
    tasks: ids(await q('SELECT id, project_id FROM crm_tasks WHERE workspace_id=? ORDER BY id', [t.workspaceId])),
    log: ids(await q('SELECT id, project_id FROM field_log WHERE workspace_id=? ORDER BY id', [t.workspaceId])),
    links: ids(await q('SELECT id, project_id FROM field_estimators WHERE workspace_id=? ORDER BY id', [t.workspaceId])),
    moves: (await one("SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND action LIKE 'records.moved%'", [t.workspaceId])).n,
  };
}
const projectsOf = (s) => new Set(s.split(',').filter(Boolean).map((x) => Number(x.split(':')[1])));

test('happy path: an owner moves a lead contact with its deals, jobs, submissions, tasks, Job Log and notes; nothing fires', async () => {
  const t = await tenant();
  const subs = await seedLeads(t);
  const pat = subs[0].contact_id; assert.equal(subs[1].contact_id, pat);
  const queued = (await one('SELECT COUNT(*) AS n FROM jobs WHERE workspace_id=?', [t.workspaceId])).n;
  const wfEvents = (await one('SELECT COUNT(*) AS n FROM crm_workflow_events WHERE workspace_id=?', [t.workspaceId])).n;
  const r = await MV.moveToProject(t.A, { contact_id: pat, target_project_id: t.b, stage_id: t.stageB });
  assert.equal(r.moved, true);
  assert.deepEqual(r.plan.counts, { contacts: 1, opportunities: 2, jobs: 2, submissions: 2, tasks: 2, notes: 2, job_log: 2, estimator_links: 0 });
  // Pat's rows are in B; Sam's stay in A.
  for (const [table, ids] of [['crm_contacts', [pat]], ['crm_opportunities', [subs[0].opportunity_id, subs[1].opportunity_id]], ['field_jobs', [subs[0].job_id, subs[1].job_id]], ['field_estimator_submissions', [subs[0].id, subs[1].id]]]) {
    for (const id of ids) assert.equal((await one(`SELECT project_id FROM ${table} WHERE id=?`, [id])).project_id, t.b, `${table} ${id} moved`);
  }
  assert.equal((await one('SELECT project_id FROM crm_contacts WHERE id=?', [subs[2].contact_id])).project_id, t.a, 'the other lead stays');
  assert.equal((await one('SELECT project_id FROM field_estimators WHERE id=?', [t.est.id])).project_id, t.a, 'a contact move leaves the link (it still has another lead)');
  assert.ok(r.plan.warnings.some((w) => w.kind === 'link_stays'), 'and says so');
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_tasks WHERE contact_id=? AND project_id=?', [pat, t.b])).n, 2);
  assert.equal((await one('SELECT COUNT(*) AS n FROM field_log WHERE job_id IN (?) AND project_id=?', [[subs[0].job_id, subs[1].job_id], t.b])).n, 2);
  // Deals sit on the chosen stage of B; jobs on B's default workflow with the same status label; B's Job ID sequence knows the codes.
  for (const o of await q('SELECT stage_id FROM crm_opportunities WHERE contact_id=?', [pat])) assert.equal(o.stage_id, t.stageB);
  const flowB = await one('SELECT id FROM field_workflows WHERE project_id=? ORDER BY is_default DESC, id LIMIT 1', [t.b]);
  for (const j of await q('SELECT workflow_id, status FROM field_jobs WHERE contact_id=?', [pat])) { assert.equal(j.workflow_id, flowB.id); assert.ok(await one('SELECT id FROM field_statuses WHERE workflow_id=? AND label=?', [flowB.id, j.status]), `status ${j.status} exists in B`); }
  assert.ok(await one('SELECT last_n FROM field_job_seq WHERE project_id=?', [t.b]), 'B job sequence bumped past the moved Job IDs');
  // Notes follow the contact (no project column) and read from B.
  const { listNotes } = await import('../src/crm/store.js');
  assert.equal((await listNotes(t.B, pat)).length, 2);
  // One audit row per side, naming who moved what.
  const audit = await q("SELECT project_id, actor_id, action, detail FROM crm_activity WHERE workspace_id=? AND action LIKE 'records.moved%' ORDER BY id", [t.workspaceId]);
  assert.deepEqual(audit.map((x) => [x.project_id, x.action, x.actor_id]), [[t.a, 'records.moved_out', t.userId], [t.b, 'records.moved_in', t.userId]]);
  assert.match(audit[0].detail, new RegExp(`contacts ${pat}`));
  // No workflow event, no queued job (no email, SMS or reminder) came from the move.
  assert.equal((await one('SELECT COUNT(*) AS n FROM jobs WHERE workspace_id=?', [t.workspaceId])).n, queued);
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_workflow_events WHERE workspace_id=?', [t.workspaceId])).n, wfEvents);
});

async function newTargetJob(t, customerName) {
  const res = await t.owner.b.post(`/field/board?format=json&project=${t.b}`, { action: 'create', customer_name: customerName });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().result;
}

test('moved job references stay on the same jobs and the next target job gets a fresh number', async () => {
  const t = await tenant();
  const subs = await seedLeads(t);
  const jobIds = [subs[0].job_id, subs[1].job_id];
  const codesIn = project => q('SELECT field_job_id, job_code FROM field_job_codes WHERE workspace_id=? AND project_id=? AND field_job_id IN (?) ORDER BY field_job_id',
    [t.workspaceId, project, jobIds]);
  const original = await codesIn(t.a);
  assert.equal(original.length, 2);
  await MV.moveToProject(t.A, { contact_id: subs[0].contact_id, target_project_id: t.b, stage_id: t.stageB });
  assert.deepEqual(await codesIn(t.b), original);
  assert.deepEqual(await codesIn(t.a), []);
  const next = await newTargetJob(t, 'New Customer');
  assert.ok(next.structured_job_code);
  assert.ok(original.every(row => row.job_code !== next.structured_job_code));
});

test('an occupied job reference blocks preview and confirm, including a conflict after preview', async () => {
  const t = await tenant();
  const subs = await seedLeads(t);
  const resident = await newTargetJob(t, 'Different Surname');
  const input = { contact_id: subs[0].contact_id, target_project_id: t.b, stage_id: t.stageB };
  const snap = await where(t);
  const preview = await MV.previewMove(t.A, input);
  assert.ok(preview.blockers.some(b => b.kind === 'job_reference_taken' && b.job_id === subs[0].job_id && b.message.includes(resident.structured_job_code)));
  const conflict = e => e.statusCode === 409 && /job reference/i.test(e.message);
  await assert.rejects(MV.moveToProject(t.A, input), conflict);
  assert.deepEqual(await where(t), snap);

  const update = 'UPDATE field_job_codes SET job_code=? WHERE workspace_id=? AND project_id=? AND field_job_id=?';
  const key = [t.workspaceId, t.b, resident.id];
  await q(update, ['ARCHIVE-0001', ...key]);
  const ready = await MV.previewMove(t.A, input);
  assert.deepEqual(ready.blockers, []);
  const beforeRace = await where(t);
  MV.moveHooks.beforeWrite = db => db.run(update, [resident.structured_job_code, ...key]);
  await assert.rejects(MV.moveToProject(t.A, input), conflict);
  assert.deepEqual(await where(t), beforeRace);
});

test('re-running on already-moved records is a no-op', async () => {
  const t = await tenant();
  const subs = await seedLeads(t);
  await MV.moveToProject(t.A, { contact_id: subs[0].contact_id, target_project_id: t.b, stage_id: t.stageB });
  const snap = await where(t);
  const again = await MV.moveToProject(t.A, { contact_id: subs[0].contact_id, target_project_id: t.b, stage_id: t.stageB });
  assert.equal(again.moved, false); assert.equal(again.noop, true);
  assert.deepEqual(await where(t), snap, 'nothing changed, no second audit row');
});

test('a failure mid-transaction rolls everything back', async () => {
  const t = await tenant();
  const subs = await seedLeads(t);
  const snap = await where(t);
  MV.moveHooks.afterTable = (table) => { if (table === 'field_jobs') throw new Error('boom mid-move'); };
  await assert.rejects(MV.moveToProject(t.A, { contact_id: subs[0].contact_id, target_project_id: t.b, stage_id: t.stageB }), /boom mid-move/);
  MV.moveHooks.afterTable = null;
  assert.deepEqual(await where(t), snap, 'contacts, deals, jobs, submissions, tasks and log all still in A; no audit row');
});

test('cross-tenant: a project of another workspace, or a record of another workspace, is refused with a clear error', async () => {
  const t = await tenant(); const other = await tenant();
  const subs = await seedLeads(t);
  const snap = await where(t);
  await assert.rejects(MV.moveToProject(t.A, { contact_id: subs[0].contact_id, target_project_id: other.b, stage_id: other.stageB }), (e) => e.statusCode === 404 && /not in this workspace/i.test(e.message));
  await assert.rejects(MV.previewMove(t.A, { contact_id: subs[0].contact_id, target_project_id: other.b }), (e) => e.statusCode === 404 && /not in this workspace/i.test(e.message));
  await assert.rejects(MV.moveToProject(other.A, { contact_id: subs[0].contact_id, target_project_id: other.b, stage_id: other.stageB }), (e) => e.statusCode === 404);
  await assert.rejects(MV.moveToProject(t.A, { contact_id: subs[0].contact_id, target_project_id: t.b, stage_id: other.stageB }), (e) => e.statusCode === 400 && /stage/i.test(e.message));
  await assert.rejects(MV.moveToProject(t.A, { contact_id: subs[0].contact_id, target_project_id: t.a, stage_id: t.stageB }), (e) => e.statusCode === 400);
  assert.deepEqual(await where(t), snap);
  const r = await other.owner.b.post(`/crm/contacts?format=json&project=${other.a}`, { action: 'move-project', contact_id: subs[0].contact_id, target_project_id: t.b, stage_id: t.stageB });
  assert.equal(r.statusCode, 404, r.body);
  assert.deepEqual(await where(t), snap);
});

test('non-manager refused: member and viewer get 403 in the app; a member scope is refused in the store; an API key cannot', async () => {
  const t = await tenant();
  const subs = await seedLeads(t);
  const snap = await where(t);
  const body = { action: 'move-project', contact_id: subs[0].contact_id, target_project_id: t.b, stage_id: t.stageB };
  for (const role of ['member', 'viewer']) {
    const u = await addUser(t, role);
    assert.equal((await u.c.act(body)).statusCode, 403, role);
    assert.equal((await u.c.act({ ...body, action: 'move-project-preview' })).statusCode, 403, `${role} preview`);
    await assert.rejects(MV.moveToProject({ ...t.A, userId: u.id }, body), (e) => e.statusCode === 403);
  }
  await assert.rejects(MV.moveToProject({ ...t.A, userId: null }, body), (e) => e.statusCode === 403, 'a call with no person behind it is refused');
  const mint = await t.owner.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0]; assert.ok(key);
  const viaKey = await app.inject({ method: 'POST', url: `/api/v1/tools/crm/contacts?project=${t.a}`, headers: { authorization: `Bearer ${key}` }, payload: { project: t.a, run: true, action: 'move-project', params: body } });
  assert.equal(viaKey.statusCode, 403, viaKey.body);
  assert.deepEqual(await where(t), snap);
  // Owner and admin can.
  const admin = await addUser(t, 'admin');
  const ok2 = await admin.c.act(body);
  assert.equal(ok2.statusCode, 200, ok2.body);
  assert.equal(ok2.json().result.moved, true);
});

test('dry run writes nothing and returns the plan; the duplicate email in the target blocks without merging or deleting', async () => {
  const t = await tenant();
  const subs = await seedLeads(t);
  // B already holds a contact with Pat's email and phone (like a test lead typed in by hand).
  const dup = (await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)', [t.workspaceId, t.b, 'Pat Earlier', 'pat@example.com', '+18595550101'])).insertId;
  const snap = await where(t);
  const plan = await MV.previewMove(t.A, { estimator_id: t.est.id, target_project_id: t.b, stage_id: t.stageB });
  assert.equal(plan.dry_run, true);
  assert.deepEqual(plan.counts, { contacts: 2, opportunities: 3, jobs: 3, submissions: 3, tasks: 3, notes: 3, job_log: 3, estimator_links: 1 });
  assert.deepEqual(plan.ids.contacts, [subs[0].contact_id, subs[2].contact_id]);
  assert.ok(plan.blockers.some((b) => b.kind === 'duplicate_email' && b.contact_id === subs[0].contact_id && b.target_contact_id === dup), JSON.stringify(plan.blockers));
  assert.ok(plan.warnings.some((w) => w.kind === 'duplicate_phone' && w.target_contact_id === dup), 'the phone match is reported too');
  assert.deepEqual(await where(t), snap, 'preview wrote nothing');
  // The route preview is the same plan and also writes nothing.
  const r = await t.owner.act({ action: 'move-project-preview', estimator_id: t.est.id, target_project_id: t.b, stage_id: t.stageB });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().result.counts.contacts, 2);
  assert.deepEqual(await where(t), snap);
  // The real move refuses (409) while the duplicate stands, and merges or deletes nothing.
  await assert.rejects(MV.moveToProject(t.A, { estimator_id: t.est.id, target_project_id: t.b, stage_id: t.stageB }), (e) => e.statusCode === 409 && /already/i.test(e.message));
  assert.deepEqual(await where(t), snap);
  assert.ok(await one('SELECT id FROM crm_contacts WHERE id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [dup, t.b]), 'the target contact is untouched');
});

test('duplicate-email guard: whitespace and case variants block the preview and the move; nothing is merged or deleted', async () => {
  // Same TRIM+LOWER match as src/crm/contact-dupes.js (lower()). A raw email=? compare misses a leading space
  // on the target, or leading and trailing spaces on the source, and would leave two contacts for one address.
  const variants = [
    { name: 'uppercase target', targetEmail: 'PAT@EXAMPLE.COM' },
    { name: 'mixed-case source', sourceEmail: 'Pat@Example.COM', targetEmail: 'pat@example.com' },
    { name: 'trailing-space target', targetEmail: 'pat@example.com ' },
    { name: 'leading-space target', targetEmail: ' pat@example.com' },
    { name: 'leading and trailing space on the source', sourceEmail: ' pat@example.com ', targetEmail: 'pat@example.com' },
  ];
  const failed = [];
  for (const v of variants) {
    try {
      const t = await tenant();
      await E.submitEstimate(t.est, lead(), { geocode: false });
      const contact = await one('SELECT id FROM crm_contacts WHERE project_id=? AND email=?', [t.a, 'pat@example.com']);
      assert.ok(contact, v.name);
      if (v.sourceEmail) await q('UPDATE crm_contacts SET email=? WHERE id=?', [v.sourceEmail, contact.id]);
      const dup = (await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)', [t.workspaceId, t.b, 'Pat Earlier', v.targetEmail, '859-555-9999'])).insertId;
      const snap = await where(t);
      const plan = await MV.previewMove(t.A, { contact_id: contact.id, target_project_id: t.b, stage_id: t.stageB });
      assert.equal(plan.dry_run, true, `${v.name}: preview must be a dry run`);
      assert.ok(plan.blockers.some((b) => b.kind === 'duplicate_email' && b.contact_id === contact.id && b.target_contact_id === dup), `${v.name}: preview blockers ${JSON.stringify(plan.blockers)}`);
      assert.deepEqual(await where(t), snap, `${v.name}: preview wrote nothing`);
      await assert.rejects(MV.moveToProject(t.A, { contact_id: contact.id, target_project_id: t.b, stage_id: t.stageB }), (e) => e.statusCode === 409 && /already/i.test(e.message), v.name);
      assert.deepEqual(await where(t), snap, `${v.name}: move wrote nothing`);
      assert.ok(await one('SELECT id FROM crm_contacts WHERE id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [dup, t.b]), `${v.name}: the target contact is untouched`);
      assert.equal((await one('SELECT project_id FROM crm_contacts WHERE id=?', [contact.id])).project_id, t.a, `${v.name}: the source contact stays`);
    } catch (e) { failed.push(`${v.name}: ${e.message}`); }
  }
  assert.equal(failed.length, 0, failed.join('\n'));
});

test('duplicate-email guard: tab and NBSP on the target, or on both sides, block with a 409; nothing is merged or deleted', async () => {
  // JS emailKey() / String#trim strips tab and NBSP; MySQL TRIM() strips only 0x20, so a SQL LOWER(TRIM(email))= ? miss
  // a leading tab or NBSP on the target (the move would succeed and leave two contacts). Tab or NBSP on both sides
  // hits uq_crm_contact_email; that must be a 409, not a raw Duplicate entry. ZWSP is out of scope.
  const variants = [
    { name: 'tab on the target', targetEmail: '\tpat@example.com' },
    { name: 'NBSP on the target', targetEmail: '\u00A0pat@example.com' },
    { name: 'tab on both sides', sourceEmail: '\tpat@example.com', targetEmail: '\tpat@example.com' },
    { name: 'NBSP on both sides', sourceEmail: '\u00A0pat@example.com', targetEmail: '\u00A0pat@example.com' },
  ];
  const failed = [];
  for (const v of variants) {
    try {
      const t = await tenant();
      await E.submitEstimate(t.est, lead(), { geocode: false });
      const contact = await one('SELECT id FROM crm_contacts WHERE project_id=? AND email=?', [t.a, 'pat@example.com']);
      assert.ok(contact, v.name);
      if (v.sourceEmail) await q('UPDATE crm_contacts SET email=? WHERE id=?', [v.sourceEmail, contact.id]);
      const dup = (await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)', [t.workspaceId, t.b, 'Pat Earlier', v.targetEmail, '859-555-9999'])).insertId;
      const snap = await where(t);
      const plan = await MV.previewMove(t.A, { contact_id: contact.id, target_project_id: t.b, stage_id: t.stageB });
      assert.equal(plan.dry_run, true, `${v.name}: preview must be a dry run`);
      assert.ok(plan.blockers.some((b) => b.kind === 'duplicate_email' && b.contact_id === contact.id && b.target_contact_id === dup), `${v.name}: preview blockers ${JSON.stringify(plan.blockers)}`);
      assert.deepEqual(await where(t), snap, `${v.name}: preview wrote nothing`);
      await assert.rejects(MV.moveToProject(t.A, { contact_id: contact.id, target_project_id: t.b, stage_id: t.stageB }), (e) => e.statusCode === 409 && /already belongs to contact/i.test(e.message) && !/Duplicate entry/i.test(e.message), v.name);
      assert.deepEqual(await where(t), snap, `${v.name}: move wrote nothing`);
      assert.ok(await one('SELECT id FROM crm_contacts WHERE id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [dup, t.b]), `${v.name}: the target contact is untouched`);
      assert.equal((await one('SELECT project_id FROM crm_contacts WHERE id=?', [contact.id])).project_id, t.a, `${v.name}: the source contact stays`);
    } catch (e) { failed.push(`${v.name}: ${e.message}`); }
  }
  assert.equal(failed.length, 0, failed.join('\n'));
});

test('a unique-key collision mid-move becomes a 409 with the duplicate-email message, and rolls back', async () => {
  // Backstop: if a contact with the same email lands in the target after the preview (or the guard misses it),
  // uq_crm_contact_email must become a 409 with the same blocker message, not a raw Duplicate entry. The transaction rolls back.
  const t = await tenant();
  await E.submitEstimate(t.est, lead(), { geocode: false });
  const contact = await one('SELECT id FROM crm_contacts WHERE project_id=? AND email=?', [t.a, 'pat@example.com']);
  const snap = await where(t);
  MV.moveHooks.beforeWrite = async (db) => {
    await db.run('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, t.b, 'Pat Later', 'pat@example.com']);
  };
  try {
    await assert.rejects(MV.moveToProject(t.A, { contact_id: contact.id, target_project_id: t.b, stage_id: t.stageB }), (e) => e.statusCode === 409 && /already belongs to contact/i.test(e.message) && /never merges or deletes/i.test(e.message) && !/Duplicate entry/i.test(e.message));
  } finally {
    MV.moveHooks.beforeWrite = null;
  }
  assert.deepEqual(await where(t), snap, 'the move and the mid-transaction insert both rolled back');
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=? AND email=?', [t.b, 'pat@example.com'])).n, 0, 'the hook insert did not stay');
});

test('duplicate-phone warning: spaced or formatted numbers still match, and the preview writes nothing', async () => {
  // digits() already strips non-digits; a raw phone=? compare is not used. This locks that in.
  const t = await tenant();
  await E.submitEstimate(t.est, lead({ phone: '859-555-0101' }), { geocode: false });
  const contact = await one('SELECT id FROM crm_contacts WHERE project_id=? AND email=?', [t.a, 'pat@example.com']);
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)', [t.workspaceId, t.b, 'Pat Earlier', 'other@example.com', '  +1 (859) 555-0101  ']);
  const snap = await where(t);
  const plan = await MV.previewMove(t.A, { contact_id: contact.id, target_project_id: t.b, stage_id: t.stageB });
  assert.ok(plan.warnings.some((w) => w.kind === 'duplicate_phone' && w.contact_id === contact.id), JSON.stringify(plan.warnings));
  assert.ok(!plan.blockers.some((b) => b.kind === 'duplicate_email'), 'email is different, so the email guard stays quiet');
  assert.deepEqual(await where(t), snap, 'preview wrote nothing');
});

test('the whole estimator link moves with all its submissions; a partial link move keeps the link', async () => {
  const t = await tenant();
  const subs = await seedLeads(t);
  await E.logEvent(t.est, 'start', 'sess-1');
  const r = await MV.moveToProject(t.A, { estimator_id: t.est.id, target_project_id: t.b, stage_id: t.stageB });
  assert.equal(r.moved, true);
  const w = await where(t);
  for (const k of ['contacts', 'deals', 'jobs', 'subs', 'tasks', 'links']) assert.deepEqual([...projectsOf(w[k])], [t.b], k);
  assert.equal((await one('SELECT COUNT(*) AS n FROM field_estimator_events WHERE estimator_id=? AND project_id<>?', [t.est.id, t.b])).n, 0);
  // The moved link still takes leads, now into B.
  const moved = await E.estimatorByToken(t.token);
  assert.equal(moved.project_id, t.b);
  await E.submitEstimate(moved, lead({ email: 'new@example.com', name: 'New Lead' }), { geocode: false });
  assert.equal((await one("SELECT project_id FROM crm_contacts WHERE email='new@example.com'")).project_id, t.b);
  void subs;
});

test('rows the column scan cannot see (custom field values, field files, object links, task activity links) block the move and nothing changes', async () => {
  const t = await tenant();
  const subs = await seedLeads(t);
  const pat = subs[0].contact_id;
  const field = (await q("INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type) VALUES (?,?,'contact','roof_age','Roof age','text')", [t.workspaceId, t.a])).insertId;
  const snap = await where(t);
  const go = () => MV.moveToProject(t.A, { contact_id: pat, target_project_id: t.b, stage_id: t.stageB });
  const tablesOf = async () => (await MV.previewMove(t.A, { contact_id: pat, target_project_id: t.b, stage_id: t.stageB })).blockers.filter((b) => b.kind === 'linked_rows').map((b) => b.table);
  assert.ok(!(await tablesOf()).includes('crm_custom_field_values'), 'no value yet: nothing blocks on it');
  await q("INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,'12 years')", [field, pat, t.workspaceId, t.a]);
  assert.ok((await tablesOf()).includes('crm_custom_field_values'));
  await assert.rejects(go(), (e) => e.statusCode === 409 && /crm_custom_field_values/.test(e.message));
  await q('DELETE FROM crm_custom_field_values WHERE field_id=?', [field]);
  await q("INSERT INTO crm_object_links (workspace_id, project_id, record_id, target_kind, target_id) VALUES (?,?,1,'contact',?)", [t.workspaceId, t.a, pat]);
  assert.ok((await tablesOf()).includes('crm_object_links'));
  await assert.rejects(go(), (e) => e.statusCode === 409 && /crm_object_links/.test(e.message));
  await q('DELETE FROM crm_object_links WHERE workspace_id=?', [t.workspaceId]);
  const task = (await one('SELECT id FROM crm_tasks WHERE workspace_id=? AND contact_id=? ORDER BY id LIMIT 1', [t.workspaceId, pat])).id;
  await q("INSERT INTO crm_activity_links (workspace_id, project_id, kind, activity_id, target_kind, target_id) VALUES (?,?,'task',?,'company',1)", [t.workspaceId, t.a, task]);
  assert.ok((await tablesOf()).includes('crm_activity_links'));
  await assert.rejects(go(), (e) => e.statusCode === 409 && /crm_activity_links/.test(e.message));
  assert.deepEqual(await where(t), snap, 'every refused move left every row where it was');
  await q('DELETE FROM crm_activity_links WHERE workspace_id=?', [t.workspaceId]);
  assert.equal((await go()).moved, true, 'once the extra rows are settled the same move goes through');
});
test('a project name with a quote cannot break out of the confirm handler (no script injection from a renamed project)', async () => {
  const t = await tenant();
  const subs = await seedLeads(t);
  const evil = "x');window.__pwned=1;//";
  await q('UPDATE projects SET name=? WHERE id=?', [evil, t.b]);
  const pv = await t.owner.b.post(`/crm/contacts?project=${t.a}&contact=${subs[0].contact_id}`, { action: 'move-project-preview', contact_id: subs[0].contact_id, target_project_id: t.b, stage_id: t.stageB });
  assert.equal(pv.statusCode, 200, pv.body.slice(0, 300));
  const form = pv.body.slice(pv.body.indexOf('data-move-plan'));
  assert.doesNotMatch(form, /window\.confirm\('[^"]*__pwned/, 'the name is not inside the JavaScript string');
  assert.doesNotMatch(form, /onsubmit="[^"]*__pwned/, 'the name is not inside any handler');
  assert.match(form, /data-confirm="Move these records to x&#39;\);window\.__pwned=1;\/\/\?"/, 'the name only appears HTML-escaped in a data attribute');
});
test('the contact page shows the Move to project form (CSRF) to an owner only', async () => {
  const t = await tenant();
  const subs = await seedLeads(t);
  const page = await t.owner.page(`&contact=${subs[0].contact_id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /name="action" value="move-project-preview"/);
  assert.match(page.body, /data-move-project/);
  assert.match(page.body.slice(page.body.indexOf('data-move-project')), /name="_csrf"/);
  assert.match(page.body, /Roofing/, 'the other project is offered');
  const member = await addUser(t, 'member');
  const mp = await member.c.page(`&contact=${subs[0].contact_id}`);
  assert.equal(mp.statusCode, 200);
  assert.doesNotMatch(mp.body, /data-move-project/);
  // Preview through the form renders the plan without redirecting, then the confirm button carries the same input.
  const pv = await t.owner.b.post(`/crm/contacts?project=${t.a}&contact=${subs[0].contact_id}`, { action: 'move-project-preview', contact_id: subs[0].contact_id, target_project_id: t.b, stage_id: t.stageB });
  assert.equal(pv.statusCode, 200, pv.body.slice(0, 300));
  assert.match(pv.body, /data-move-plan/);
  assert.match(pv.body, /name="action" value="move-project"/);
});
