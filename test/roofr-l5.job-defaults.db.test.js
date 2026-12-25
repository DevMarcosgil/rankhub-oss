// Roofr L5 (2026-11-23, migration 498): default folders land on every new job; card title and folders save from Settings.
// Fixture names are fake. Nothing here sends email.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const si = await import('../src/field/settings-i.js');
const { getProfile, clearProfileCache } = await import('../src/field/workspace-profile.js');
const { performanceData } = await import('../src/field/performance.js');
const crm = await import('../src/crm/store.js');

before(() => assert.ok(ok, 'test database must be available'));
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); clearProfileCache(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, projectId: p.insertId, userId, role: 'owner' };
}

test('saved default folders are created on each new job, only in that company', async () => {
  const a = await tenant('folders-a@example.com');
  const b = await tenant('folders-b@example.com');
  await si.savePreferences(a, { default_job_folders: 'Before photos\nAfter photos\nbefore photos', job_card_title: 'customer' });
  const prof = await getProfile(a.workspaceId, { fresh: true });
  assert.deepEqual(prof.default_job_folders, ['Before photos', 'After photos']);
  assert.equal(prof.job_card_title, 'customer');

  const j1 = await field.createJobTx(a, { customer_name: 'Folder Test One' });
  const j2 = await field.createJobTx(a, { customer_name: 'Folder Test Two' });
  const jb = await field.createJobTx(b, { customer_name: 'Other Company' });
  const names = async (id) => (await q('SELECT name FROM field_job_folders WHERE job_id=? ORDER BY id', [id])).map(r => r.name);
  assert.deepEqual(await names(j1.id), ['Before photos', 'After photos']);
  assert.deepEqual(await names(j2.id), ['Before photos', 'After photos']);
  assert.deepEqual(await names(jb.id), []);

  // Clearing the list stops new folders; existing ones stay.
  await si.savePreferences(a, { default_job_folders: '' });
  clearProfileCache();
  const j3 = await field.createJobTx(a, { customer_name: 'Folder Test Three' });
  assert.deepEqual(await names(j3.id), []);
  assert.deepEqual(await names(j1.id), ['Before photos', 'After photos']);
});

test('speed to lead counts a moved job and a waiting job', async () => {
  const a = await tenant('speed@example.com');
  const moved = await field.createJobTx(a, { customer_name: 'Speed Moved' });
  await field.createJobTx(a, { customer_name: 'Speed Waiting' });
  await q("UPDATE field_jobs SET created_at=DATE_SUB(NOW(3), INTERVAL 3 HOUR) WHERE workspace_id=?", [a.workspaceId]);
  await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, created_at) VALUES (?,?,?,'status','Status: Needs Bid → Bid Submitted', DATE_SUB(NOW(3), INTERVAL 1 HOUR))", [a.workspaceId, a.projectId, moved.id]);
  const d = await performanceData(a, { range: 'last_3_months' });
  assert.equal(d.period.speed_to_lead.jobs, 1);
  assert.equal(d.period.speed_to_lead.waiting, 1);
  assert.ok(Math.abs(d.period.speed_to_lead.avg_hours - 2) < 0.2, `avg ${d.period.speed_to_lead.avg_hours}`);
});

test('review fix: a status change saved from Edit job details counts as the first move', async () => {
  const a = await tenant('speed-edit@example.com');
  const job = await field.createJobTx(a, { customer_name: 'Speed Edited' });
  await q("UPDATE field_jobs SET created_at=DATE_SUB(NOW(3), INTERVAL 2 HOUR) WHERE id=?", [job.id]);
  const fresh = (await q('SELECT revision FROM field_jobs WHERE id=?', [job.id]))[0];
  await field.updateJob(a, { job_id: job.id, revision: fresh.revision, status: 'Bid Submitted' });
  const kinds = (await q('SELECT kind FROM field_log WHERE job_id=? ORDER BY id', [job.id])).map(r => r.kind);
  assert.deepEqual(kinds, ['new_job', 'status'], 'one status line, no update_job line repeating it');
  const d = await performanceData(a, { range: 'last_3_months' });
  assert.equal(d.period.speed_to_lead.jobs, 1);
  assert.equal(d.period.speed_to_lead.waiting, 0);
});

test('review fix: a job created in Sold is not waiting; a merged-in status line older than the job is ignored', async () => {
  const a = await tenant('speed-sold@example.com');
  await field.createJobTx(a, { customer_name: 'Made Sold', status: 'Sold' });
  const lead = await field.createJobTx(a, { customer_name: 'Merged Lead' });
  await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, created_at) VALUES (?,?,?,'status','Status: Needs Bid → Bid Submitted', DATE_SUB(NOW(3), INTERVAL 2 DAY))", [a.workspaceId, a.projectId, lead.id]);
  const d = await performanceData(a, { range: 'last_3_months' });
  assert.equal(d.period.speed_to_lead.jobs, 0);
  assert.equal(d.period.speed_to_lead.waiting, 1, 'only the lead waits; the Sold job is not a lead');
});

// Round 2 (2026-11-27): one Job Log line per status edit; speed to lead measures jobs that started as leads.
const logAfter = async (jobId, afterId) => (await q('SELECT kind, said FROM field_log WHERE job_id=? AND id>? ORDER BY id', [jobId, afterId])).map(r => [r.kind, r.said]);
const lastLogId = async (jobId) => Number((await q('SELECT COALESCE(MAX(id), 0) AS n FROM field_log WHERE job_id=?', [jobId]))[0].n);
const revisionOf = async (jobId) => (await q('SELECT revision FROM field_jobs WHERE id=?', [jobId]))[0].revision;

test('round 2: an edit that changes only the status leaves exactly one new log line', async () => {
  const a = await tenant('one-line@example.com');
  const job = await field.createJobTx(a, { customer_name: 'One Line' });
  const from = await lastLogId(job.id);
  await field.updateJob(a, { job_id: job.id, revision: await revisionOf(job.id), status: 'Bid Submitted' });
  assert.deepEqual(await logAfter(job.id, from), [['status', 'Status: Needs Bid → Bid Submitted']]);
});

test('round 2: an edit of status and price leaves one update_job line (price only) and one status line', async () => {
  const a = await tenant('two-lines@example.com');
  const job = await field.createJobTx(a, { customer_name: 'Two Lines' });
  let from = await lastLogId(job.id);
  await field.updateJob(a, { job_id: job.id, revision: await revisionOf(job.id), status: 'Bid Submitted', price: '9,000' });
  assert.deepEqual(await logAfter(job.id, from), [['update_job', 'Repair Price: (blank) → $9,000.00'], ['status', 'Status: Needs Bid → Bid Submitted']]);
  // A typed said stays on the update_job line; the status line is the plain one.
  from = await lastLogId(job.id);
  await field.updateJob(a, { job_id: job.id, revision: await revisionOf(job.id), status: 'Sold', said: 'Customer signed on site' });
  assert.deepEqual(await logAfter(job.id, from), [['update_job', 'Customer signed on site'], ['status', 'Status: Bid Submitted → Sold']]);
});

test('round 2: a won-deal job the crew moves later is left out of the average', async () => {
  const a = await tenant('speed-won@example.com');
  await field.listStatuses(a); // seeds the Default workflow: lead-ness comes from field_statuses.kind
  const crm = await import('../src/crm/store.js');
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [a.workspaceId, a.projectId, 'Won Deal Customer']);
  const stage = (await q('SELECT id FROM crm_stages WHERE pipeline_id=? ORDER BY position LIMIT 1', [await crm.ensurePipeline(a)]))[0];
  const o = await q('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents) VALUES (?,?,?,?,?,?)', [a.workspaceId, a.projectId, c.insertId, stage.id, 'Won reroof', 500000]);
  const deal = (await q('SELECT * FROM crm_opportunities WHERE id=?', [o.insertId]))[0];
  const won = await crm.tx(db => field.jobForWonDeal(db, a, deal));
  assert.equal(won.status, 'Sold');
  const lead = await field.createJobTx(a, { customer_name: 'Speed Lead' });
  await q('UPDATE field_jobs SET created_at=DATE_SUB(NOW(3), INTERVAL 30 HOUR) WHERE id=?', [won.id]);
  await q('UPDATE field_jobs SET created_at=DATE_SUB(NOW(3), INTERVAL 2 HOUR) WHERE id=?', [lead.id]);
  await field.moveJob(a, { job_id: won.id, status: 'Scheduled', expected_status: 'Sold' });
  await field.moveJob(a, { job_id: lead.id, status: 'Bid Submitted', expected_status: 'Needs Bid' });
  const s = (await performanceData(a, { range: 'last_3_months' })).period.speed_to_lead;
  assert.equal(s.jobs, 1, 'only the lead is averaged');
  assert.equal(s.waiting, 0);
  assert.ok(Math.abs(s.avg_hours - 2) < 0.2, `avg ${s.avg_hours}: the 30 hours of the won job are not in it`);
});

test('round 2: a workflow whose first status is custom counts its new jobs as waiting leads', async () => {
  const a = await tenant('speed-custom@example.com');
  await field.listStatuses(a);
  const boards = await import('../src/field/boards.js');
  const wf = (await boards.listWorkflows(a))[0];
  const st = await boards.addStatus(a, { workflow_id: wf.id, label: 'New lead', kind: 'open', journey_step: 'new_lead' });
  await boards.moveStatus(a, { status_id: st.id, order: String(st.id) });
  const waiting = await field.createJobTx(a, { customer_name: 'Custom Waiting' });
  const moved = await field.createJobTx(a, { customer_name: 'Custom Moved' });
  assert.equal(waiting.status, 'New lead', 'BUG-053: a new job takes the first status');
  await q('UPDATE field_jobs SET created_at=DATE_SUB(NOW(3), INTERVAL 4 HOUR) WHERE id=?', [moved.id]);
  await field.moveJob(a, { job_id: moved.id, status: 'Needs Bid', expected_status: 'New lead' });
  const s = (await performanceData(a, { range: 'last_3_months' })).period.speed_to_lead;
  assert.equal(s.waiting, 1, 'the job still in New lead waits');
  assert.equal(s.jobs, 1, 'the job that left New lead is averaged');
  assert.ok(Math.abs(s.avg_hours - 4) < 0.2, `avg ${s.avg_hours}`);
});

test('round 2: a status line written in the job\'s own create transaction still counts', async () => {
  const a = await tenant('speed-same-tx@example.com');
  const crm = await import('../src/crm/store.js');
  await crm.tx(async db => {
    const j = await field.createJob(db, a, { customer_name: 'Same Transaction' });
    return field.moveJobIn(db, a, { job_id: j.id, status: 'Bid Submitted', expected_status: j.status });
  });
  const s = (await performanceData(a, { range: 'last_3_months' })).period.speed_to_lead;
  assert.deepEqual({ jobs: s.jobs, waiting: s.waiting }, { jobs: 1, waiting: 0 });
  assert.ok(s.avg_hours >= 0 && s.avg_hours < 0.1, `avg ${s.avg_hours}`);
});

test('review fix: eight job creations at once with a cold profile cache all finish', async () => {
  const a = await tenant('pool@example.com');
  await si.savePreferences(a, { default_job_folders: 'Before photos' });
  clearProfileCache();
  const made = await Promise.race([
    Promise.all(Array.from({ length: 8 }, (_, i) => field.createJobTx(a, { customer_name: `Pool ${i}` }))),
    new Promise((_, rej) => setTimeout(() => rej(new Error('job creation hung')), 20000)),
  ]);
  assert.equal(made.length, 8);
});

// Round 2: no pooled read inside a job or deal transaction. Each call gets its own scope object, as each request does,
// so the per-scope role memo cannot hide a pooled read.
const hangs = (ms, what) => new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} hung`)), ms).unref());

test('round 2: eight job creations at once for an existing customer all finish', async () => {
  const a = await tenant('pool-contact@example.com');
  await si.savePreferences(a, { default_job_folders: 'Before photos' });
  const c = await crm.createContactTx({ ...a }, { name: 'Pool Existing' });
  clearProfileCache();
  const made = await Promise.race([
    Promise.all(Array.from({ length: 8 }, (_, i) => field.createJobTx({ ...a }, i % 2 ? { contact_id: c.id } : { customer_name: 'Pool Existing' }))),
    hangs(20000, 'job creation for an existing contact'),
  ]);
  assert.equal(made.length, 8);
  assert.ok(made.every(j => Number(j.contact_id) === Number(c.id)));
});

test('round 2: eight deals moved to Won at once all finish and each gets its job', async () => {
  const a = await tenant('pool-won@example.com');
  const pipe = await crm.readPipeline({ ...a });
  const open = pipe.stages.find(s => s.kind === 'open'); const won = pipe.stages.find(s => s.kind === 'won');
  const deals = [];
  for (let i = 0; i < 8; i++) {
    const c = await crm.createContactTx({ ...a }, { name: `Won Pool ${i}` });
    deals.push(await crm.createOpportunityTx({ ...a }, { contact_id: c.id, stage_id: open.id, title: `Won Pool ${i}`, amount_cents: 250000 }));
  }
  clearProfileCache();
  const moved = await Promise.race([
    Promise.all(deals.map(d => crm.moveOpportunity({ ...a }, { opportunity_id: d.id, stage_id: won.id, expected_stage_id: open.id }))),
    hangs(30000, 'moving deals to Won'),
  ]);
  assert.equal(moved.length, 8);
  const jobs = await q('SELECT status, price_cents FROM field_jobs WHERE workspace_id=? AND opportunity_id IS NOT NULL', [a.workspaceId]);
  assert.equal(jobs.length, 8);
  assert.ok(jobs.every(j => j.status === 'Sold' && Number(j.price_cents) === 250000), 'the owner holds money.edit, so each job keeps the price');
});

// Round 3: the job gate (lockJob → requireJobAccess) and the deal → job sync (team.can) read in the transaction too.
// A member with a field role carrying both restrictions, so the role reads go past the owner shortcut.
async function restricted(a, email) {
  const u = await q("INSERT INTO users (workspace_id, email, password_hash, role, name) VALUES (?,?,?,?,?)", [a.workspaceId, email, 'x', 'member', 'Pool Member']);
  const r = await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [a.workspaceId, `Pool ${email}`, JSON.stringify(['jobs.view', 'jobs.edit', 'jobs.assigned_only', 'crm.assigned_only'])]);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [a.workspaceId, u.insertId, r.insertId]);
  return { workspaceId: a.workspaceId, projectId: a.projectId, userId: u.insertId, role: 'member' };
}

test('round 3: eight deals that already have their job moved to Won at once all finish and each job is Sold', async () => {
  const a = await tenant('pool-won-job@example.com');
  const won = (await crm.readPipeline({ ...a })).stages.find(s => s.kind === 'won');
  const deals = [];
  for (let i = 0; i < 8; i++) {
    const j = await field.createJobTx({ ...a }, { customer_name: `Won Job ${i}` });
    deals.push((await q('SELECT id, stage_id FROM crm_opportunities WHERE id=?', [j.opportunity_id]))[0]);
  }
  clearProfileCache();
  const moved = await Promise.race([
    Promise.all(deals.map(d => crm.moveOpportunity({ ...a }, { opportunity_id: d.id, stage_id: won.id, expected_stage_id: d.stage_id }))),
    hangs(30000, 'moving deals with jobs to Won'),
  ]);
  assert.equal(moved.length, 8);
  const jobs = await q('SELECT status FROM field_jobs WHERE workspace_id=? AND opportunity_id IN (?)', [a.workspaceId, deals.map(d => d.id)]);
  assert.equal(jobs.length, 8);
  assert.ok(jobs.every(j => j.status === 'Sold'), JSON.stringify(jobs));
});

test('round 3: eight board moves at once all finish', async () => {
  const a = await tenant('pool-move@example.com');
  const jobs = [];
  for (let i = 0; i < 8; i++) jobs.push(await field.createJobTx({ ...a }, { customer_name: `Move ${i}` }));
  clearProfileCache();
  const moved = await Promise.race([
    Promise.all(jobs.map(j => field.moveJob({ ...a }, { job_id: j.id, status: 'Bid Submitted', expected_status: j.status }))),
    hangs(30000, 'moving jobs'),
  ]);
  assert.equal(moved.length, 8);
  assert.ok(moved.every(j => j.status === 'Bid Submitted'));
});

test('round 3: eight job saves at once by a restricted member all finish; an unassigned job is still a 404', async () => {
  const a = await tenant('pool-update@example.com');
  const m = await restricted(a, 'pool-member@example.com');
  const jobs = [];
  for (let i = 0; i < 8; i++) {
    const j = await field.createJobTx({ ...a }, { customer_name: `Save ${i}` });
    await q('INSERT INTO field_job_assignments (workspace_id, project_id, job_id, user_id) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, j.id, m.userId]);
    jobs.push(j);
  }
  const other = await field.createJobTx({ ...a }, { customer_name: 'Not Assigned' });
  clearProfileCache();
  const saved = await Promise.race([
    Promise.all(jobs.map(j => field.updateJob({ ...m }, { job_id: j.id, revision: j.revision, status: 'Bid Submitted' }))),
    hangs(30000, 'saving jobs'),
  ]);
  assert.equal(saved.length, 8);
  assert.ok(saved.every(j => j.status === 'Bid Submitted'));
  await assert.rejects(field.moveJob({ ...m }, { job_id: other.id, status: 'Bid Submitted', expected_status: other.status }), (e) => e.statusCode === 404);
});

test('round 2: a profile read inside a transaction is not cached over a newer save', async () => {
  const a = await tenant('pool-cache@example.com');
  await si.savePreferences(a, { limit_costing_to_managers: '0', default_job_folders: 'Old folder' });
  const inTx = await crm.tx(async (db) => {
    await db.get('SELECT * FROM workspace_profile WHERE workspace_id=?', [a.workspaceId]); // the snapshot starts here
    await si.savePreferences(a, { limit_costing_to_managers: '1', default_job_folders: 'New folder' });
    return getProfile(a.workspaceId, { db });
  });
  assert.equal(inTx.limit_costing_to_managers, 0, 'the transaction sees its own snapshot');
  const after = await getProfile(a.workspaceId);
  assert.equal(after.limit_costing_to_managers, 1);
  assert.deepEqual(after.default_job_folders, ['New folder']);
});

// Round 3 (2026-11-27): the start status is read from the first status line, a renamed custom first status still
// finds its kind by key, and property boards stay out.
test('round 3: a lead moved Needs Bid → Sold → Scheduled is averaged from its first move', async () => {
  const a = await tenant('speed-normal@example.com');
  await field.listStatuses(a);
  const lead = await field.createJobTx(a, { customer_name: 'Normal Lead' });
  assert.equal(lead.status, 'Needs Bid');
  await q('UPDATE field_jobs SET created_at=DATE_SUB(NOW(3), INTERVAL 6 HOUR) WHERE id=?', [lead.id]);
  await field.moveJob(a, { job_id: lead.id, status: 'Sold', expected_status: 'Needs Bid' });
  await field.moveJob(a, { job_id: lead.id, status: 'Scheduled', expected_status: 'Sold' });
  const s = (await performanceData(a, { range: 'last_3_months' })).period.speed_to_lead;
  assert.deepEqual({ jobs: s.jobs, waiting: s.waiting }, { jobs: 1, waiting: 0 }, 'it started in Needs Bid, though it sits in Scheduled now');
  assert.ok(Math.abs(s.avg_hours - 6) < 0.2, `avg ${s.avg_hours}`);
});

test('round 3: renaming a custom first status keeps its moved leads in the average', async () => {
  const a = await tenant('speed-rename@example.com');
  await field.listStatuses(a);
  const boards = await import('../src/field/boards.js');
  const wf = (await boards.listWorkflows(a))[0];
  const st = await boards.addStatus(a, { workflow_id: wf.id, label: 'New lead', kind: 'open', journey_step: 'new_lead' });
  await boards.moveStatus(a, { status_id: st.id, order: String(st.id) });
  const moved = await field.createJobTx(a, { customer_name: 'Rename Moved' });
  await field.createJobTx(a, { customer_name: 'Rename Waiting' });
  await q('UPDATE field_jobs SET created_at=DATE_SUB(NOW(3), INTERVAL 5 HOUR) WHERE id=?', [moved.id]);
  await field.moveJob(a, { job_id: moved.id, status: 'Needs Bid', expected_status: 'New lead' });
  await field.moveJob(a, { job_id: moved.id, status: 'Sold', expected_status: 'Needs Bid' });
  await boards.updateStatus(a, { status_id: st.id, label: 'Fresh lead' });
  const said = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='status' ORDER BY id LIMIT 1", [moved.id]))[0].said;
  assert.equal(said, 'Status: New lead → Needs Bid', 'the old line keeps the old label');
  assert.equal((await q("SELECT COUNT(*) AS n FROM field_statuses WHERE project_id=? AND label='New lead'", [a.projectId]))[0].n, 0);
  const s = (await performanceData(a, { range: 'last_3_months' })).period.speed_to_lead;
  assert.deepEqual({ jobs: s.jobs, waiting: s.waiting }, { jobs: 1, waiting: 1 }, 'the moved lead is found by the status key');
  assert.ok(Math.abs(s.avg_hours - 5) < 0.2, `avg ${s.avg_hours}`);
});

test('round 3: jobs on the Maintenance and Turn boards are not sales leads; an Inspection job on the Default board is', async () => {
  const a = await tenant('speed-pm@example.com');
  const seeds = await import('../src/pm/seeds.js');
  await seeds.seedPropertyManagement(a);
  const fix = await field.createJobTx(a, { customer_name: 'PM Fix', type: 'Maintenance' });
  const triaged = await field.createJobTx(a, { customer_name: 'PM Triaged', type: 'Maintenance' });
  const turn = await field.createJobTx(a, { customer_name: 'PM Turn', type: 'Turn' });
  assert.deepEqual([fix.status, turn.status], ['New', 'Notice'], 'kind open on the property boards');
  await field.moveJob(a, { job_id: triaged.id, status: 'Triaged', expected_status: 'New' });
  const roof = await field.createJobTx(a, { customer_name: 'Roof Lead', type: 'Repair' });
  const look = await field.createJobTx(a, { customer_name: 'Roof Inspection', type: 'Inspection' });
  assert.deepEqual([roof.status, look.status], ['Needs Bid', 'Needs Bid'], 'both on the Default board');
  const s = (await performanceData(a, { range: 'last_3_months' })).period.speed_to_lead;
  assert.deepEqual({ jobs: s.jobs, waiting: s.waiting }, { jobs: 0, waiting: 2 }, 'only the two Default-board jobs are leads');
});

test('round 3: PM_BOARD_TYPES matches the boards src/pm/seeds.js makes', async () => {
  const { PM_BOARDS } = await import('../src/pm/seeds.js');
  const { PM_BOARD_TYPES } = await import('../src/field/performance.js');
  assert.deepEqual([...PM_BOARD_TYPES].sort(), PM_BOARDS.map(b => b.job_type).sort());
});
