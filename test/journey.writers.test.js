// test/journey.writers.test.js: bulk moves and workflow steps sync like a single move.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const field = await import('../src/field/store.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);
async function scopeFor(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'acmeroofing.example']);
  return { workspaceId, projectId: p.insertId, userId };
}

test('bulk move to Scheduled: each deal gets its job, the job lands in Scheduled, days restart', async () => {
  const s = await scopeFor('a@example.com');
  const board = await crm.readPipeline(s, {});
  const bid = board.stages.find(x => x.journey_step === 'bid_sent'); const sch = board.stages.find(x => x.journey_step === 'scheduled');
  const c = await crm.createContactTx(s, { name: 'Bulk' });
  const ids = [];
  for (const t of ['One', 'Two']) ids.push((await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: bid.id, title: t, amount_cents: 1000 })).id);
  await q('UPDATE crm_opportunities SET stage_changed_at = NOW(3) - INTERVAL 9 DAY');
  await depth.bulkDeals(s, { ids, op: 'move', stage_id: sch.id });
  const jobs = await q('SELECT status FROM field_jobs ORDER BY id');
  assert.deepEqual(jobs.map(j => j.status), ['Scheduled', 'Scheduled']);
  const fresh = await one('SELECT MIN(stage_changed_at) AS t FROM crm_opportunities');
  assert.ok(Date.now() - new Date(fresh.t).getTime() < 60000, 'stage_changed_at restamped');
});

test('a workflow moving a contact\'s deal to Won makes one job; a job already linked is moved instead', async () => {
  const s = await scopeFor('b@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Flow' });
  const d = await one('SELECT * FROM crm_opportunities WHERE id=?', [job.opportunity_id]);
  const board = await crm.readPipeline(s, {});
  const won = board.stages.find(x => x.journey_step === 'won');
  const { afterDealMove } = await import('../src/journey-sync.js');
  // The same statements workflows.js runs for create_update_opportunity on an existing deal:
  await crm.tx(async db => {
    await db.run('UPDATE crm_opportunities SET stage_id=?, stage_changed_at=CURRENT_TIMESTAMP(3) WHERE id=?', [won.id, d.id]);
    await afterDealMove(db, s, d, won);
  });
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [job.id])).status, 'Sold');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs')).n), 1);
});
