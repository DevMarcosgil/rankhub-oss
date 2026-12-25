// test/journey.backfill.test.js: one-off back-fill of existing jobs, idempotent, dry run by default.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const { backfillProject, backfillArgs } = await import('../src/journey-sync.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

test('10 legacy jobs: dry run writes nothing; apply links 8, reports 2 without a customer; a second apply changes nothing', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'b@example.com', password: 'longenough123', workspaceName: 'WS' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CRR', 'acmeroofing.example']);
  const s = { workspaceId, projectId: p.insertId, userId };
  const statuses = ['Needs Bid', 'Bid Submitted', 'Sold', 'Scheduled', 'In Progress', 'Completed', 'Invoiced', 'Paid', 'Canceled', 'Paid'];
  for (const [i, st] of statuses.entries()) await field.createJobTx(s, { customer_name: `Legacy ${i}`, status: st, source: 'import' });
  // Make them look like pre-140 rows: no deal links, no deals, two without a customer.
  await q('UPDATE field_jobs SET opportunity_id=NULL'); await q('DELETE FROM crm_opportunities');
  const ids = (await q('SELECT id FROM field_jobs ORDER BY id')).map(r => r.id);
  await q('UPDATE field_jobs SET contact_id=NULL WHERE id IN (?,?)', [ids[0], ids[1]]);
  const scope = { workspaceId, projectId: p.insertId };
  const dry = await backfillProject(scope);
  assert.equal(dry.applied, false); assert.equal(dry.created, 8); assert.equal(dry.no_contact.length, 2);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_opportunities')).n), 0, 'dry run rolled back');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE opportunity_id IS NOT NULL')).n), 0, 'dry run linked nothing');
  const run = await backfillProject(scope, { apply: true });
  assert.equal(run.applied, true);
  assert.equal(run.created, 8); assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE opportunity_id IS NOT NULL')).n), 8);
  const again = await backfillProject(scope, { apply: true });
  assert.equal(again.created, 0); assert.equal(again.moved, 0); assert.equal(again.same, 8);
});

test('CLI arguments (ruling 22): --project is required, no --all, dry run unless --apply', () => {
  assert.deepEqual(backfillArgs(['--project', '2']), { projectId: 2, apply: false });
  assert.deepEqual(backfillArgs(['--project', '2', '--dry-run']), { projectId: 2, apply: false });
  assert.deepEqual(backfillArgs(['--project', '2', '--apply']), { projectId: 2, apply: true });
  assert.throws(() => backfillArgs([]), /--project/);
  assert.throws(() => backfillArgs(['--all']), /--all/);
  assert.throws(() => backfillArgs(['--all', '--apply']), /--all/);
  assert.throws(() => backfillArgs(['--project', 'x']), /--project/);
  assert.throws(() => backfillArgs(['--project', '2', '--apply', '--dry-run']), /both/);
});

test('--apply runs with automations off: published workflows get 0 events and no dispatcher is queued (review blocker 2)', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'w@example.com', password: 'longenough123', workspaceName: 'WS' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CRR', 'acmeroofing.example']);
  const s = { workspaceId, projectId: p.insertId, userId };
  for (const [i, st] of ['Needs Bid', 'Sold', 'Paid'].entries()) await field.createJobTx(s, { customer_name: `Old ${i}`, status: st, source: 'import' });
  await q('UPDATE field_jobs SET opportunity_id=NULL'); await q('DELETE FROM crm_opportunities');
  // One deal already exists on a wrong step, so apply also moves one (pipeline_stage_changed).
  await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, trigger_type, draft_definition) VALUES (?,?,'On new deal','published','opportunity_created','{}'),(?,?,'On move','published','pipeline_stage_changed','{}')", [workspaceId, p.insertId, workspaceId, p.insertId]);
  await q('DELETE FROM crm_workflow_events'); await q("DELETE FROM jobs WHERE type='crm_workflow_dispatch'");
  const scope = { workspaceId, projectId: p.insertId };
  const run = await backfillProject(scope, { apply: true });
  assert.equal(run.created, 3, 'the fixture bites: apply created the deals');
  const firstDeal = await one('SELECT o.id, o.stage_id FROM crm_opportunities o ORDER BY o.id LIMIT 1');
  const other = await one('SELECT id FROM crm_stages WHERE pipeline_id=(SELECT pipeline_id FROM crm_stages WHERE id=?) AND id<>? ORDER BY position DESC LIMIT 1', [firstDeal.stage_id, firstDeal.stage_id]);
  await q('UPDATE crm_opportunities SET stage_id=? WHERE id=?', [other.id, firstDeal.id]);
  const again = await backfillProject(scope, { apply: true });
  assert.equal(again.moved, 1, 'the fixture bites: apply moved a deal');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_events')).n), 0, 'no workflow events from the back-fill');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_workflow_dispatch'")).n), 0, 'no dispatcher kicked');
  // A normal job write afterwards still fires (the flag does not leak out of the back-fill).
  await field.createJobTx(s, { customer_name: 'Fresh' });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE event_type='opportunity_created'")).n), 1);
});

test('no_contact lists job ids, never job codes (job codes carry the customer last name)', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'n@example.com', password: 'longenough123', workspaceName: 'WS' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CRR', 'acmeroofing.example']);
  const s = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(s, { customer_name: 'Zebulon Quixley', status: 'Sold', source: 'import' });
  await q('UPDATE field_jobs SET opportunity_id=NULL, contact_id=NULL'); await q('DELETE FROM crm_opportunities');
  const dry = await backfillProject({ workspaceId, projectId: p.insertId });
  assert.deepEqual(dry.no_contact, [Number(job.id)]);
  assert.doesNotMatch(JSON.stringify(dry), /Quixley/);
});
