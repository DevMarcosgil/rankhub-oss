// test/journey.sync-job.test.js: a job write moves (or creates) its deal (spec §3, first bullet).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');
const boards = await import('../src/field/boards.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

async function scopeFor(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'acmeroofing.example']);
  return { workspaceId, projectId: p.insertId, userId };
}
const dealOf = (jobId) => one('SELECT o.*, s.journey_step FROM field_jobs j JOIN crm_opportunities o ON o.id=j.opportunity_id JOIN crm_stages s ON s.id=o.stage_id WHERE j.id=?', [jobId]);

test('a new job creates its deal in the Customer journey at its step (title = Job ID + customer, amount = price)', async () => {
  const s = await scopeFor('a@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Tom Quillfeather', price: '1250' });
  const d = await dealOf(job.id);
  assert.equal(d.journey_step, 'visit_scheduled', 'Needs Bid = visit_scheduled');
  assert.equal(d.title, `${job.job_code} Tom Quillfeather`); assert.equal(Number(d.amount_cents), 125000);
  assert.equal((await one('SELECT name FROM crm_pipelines WHERE id=(SELECT pipeline_id FROM crm_stages WHERE id=?)', [d.stage_id])).name, 'Customer journey');
});

test('status moves (board, overview edit, chat) move the deal; no loop', async () => {
  const s = await scopeFor('b@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Ross' });
  await field.moveJob(s, { job_id: job.id, status: 'Bid Submitted', expected_status: 'Needs Bid' });
  assert.equal((await dealOf(job.id)).journey_step, 'bid_sent');
  const row = await one('SELECT * FROM field_jobs WHERE id=?', [job.id]);
  await field.updateJob(s, { job_id: job.id, revision: row.revision, status: 'Sold' });
  assert.equal((await dealOf(job.id)).journey_step, 'won');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs')).n), 1, 'won on the deal did not make a second job');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_opportunities')).n), 1);
  await field.moveJob(s, { job_id: job.id, status: 'Canceled', expected_status: 'Sold' });
  assert.equal((await dealOf(job.id)).journey_step, 'lost');
});

test('imports and sheet rows sync through createJob (import.js unchanged)', async () => {
  const s = await scopeFor('c@example.com');
  const a = await field.createJobTx(s, { customer_name: 'Imported One', status: 'Paid', source: 'import' });
  const b = await field.createJobTx(s, { customer_name: 'Sheet Two', status: 'Scheduled', source: 'sheet' });
  assert.equal((await dealOf(a.id)).journey_step, 'paid');
  assert.equal((await dealOf(b.id)).journey_step, 'scheduled');
});

test('no contact, no deal, the job still saves', async () => {
  const s = await scopeFor('d@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Gone Soon' });
  await q('UPDATE field_jobs SET opportunity_id=NULL WHERE id=?', [job.id]);
  await q('DELETE FROM crm_opportunities');
  await q('UPDATE crm_contacts SET deleted_at=NOW(3)');
  await field.moveJob(s, { job_id: job.id, status: 'Bid Submitted', expected_status: 'Needs Bid' });
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [job.id])).status, 'Bid Submitted');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_opportunities')).n), 0);
  await q('UPDATE field_jobs SET contact_id=NULL WHERE id=?', [job.id]);
  await field.moveJob(s, { job_id: job.id, status: 'Sold', expected_status: 'Bid Submitted' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_opportunities')).n), 0);
});

test('custom status keys on journey_step, not the label', async () => {
  const s = await scopeFor('e@example.com');
  await field.listStatuses(s); // seeds the Default workflow
  const wf = (await boards.listWorkflows(s))[0];
  await boards.addStatus(s, { workflow_id: wf.id, label: 'Waiting on HOA', kind: 'won', journey_step: 'scheduled' });
  const job = await field.createJobTx(s, { customer_name: 'Hoa Case', status: 'Sold' });
  await field.moveJob(s, { job_id: job.id, status: 'Waiting on HOA', expected_status: 'Sold' });
  assert.equal((await dealOf(job.id)).journey_step, 'scheduled');
  // Deal → job for 'scheduled' picks the built-in Scheduled first.
  const d = await dealOf(job.id);
  const board = await crm.readPipeline(s, {});
  const inProg = board.stages.find(x => x.journey_step === 'in_progress');
  await crm.moveOpportunity(s, { opportunity_id: d.id, stage_id: inProg.id, expected_stage_id: d.stage_id });
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [job.id])).status, 'In Progress');
});

test('a signed proposal that sets Sold moves the deal', async () => {
  const s = await scopeFor('f@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Signer', status: 'Bid Submitted' });
  const { afterJobChange } = await import('../src/journey-sync.js');
  // The proposals.js sign path runs its own UPDATE; the hook call added there is what this exercises.
  await crm.tx(async db => { await db.run("UPDATE field_jobs SET status='Sold' WHERE id=?", [job.id]); await afterJobChange(db, s, job.id); });
  assert.equal((await dealOf(job.id)).journey_step, 'won');
});

test('a new job emits opportunity_created exactly once', async () => {
  const s = await scopeFor('g@example.com');
  // draft_definition is LONGTEXT NOT NULL with no default (migrations/074_crm_workflows.sql:14); emitEvent only checks status + trigger_type.
  await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, trigger_type, draft_definition) VALUES (?,?,'On new deal','published','opportunity_created','{}')", [s.workspaceId, s.projectId]);
  const job = await field.createJobTx(s, { customer_name: 'Event Once' });
  await field.moveJob(s, { job_id: job.id, status: 'Bid Submitted', expected_status: 'Needs Bid' });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE event_type='opportunity_created'")).n), 1);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE event_type='pipeline_stage_changed'")).n), 0, 'no stage_changed trigger is live, so none recorded');
});
