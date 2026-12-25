// test/journey.sync-deal.test.js: moving a deal moves its job (spec §3, second bullet).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

async function scopeFor(email, domain = 'acmeroofing.example') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', domain]);
  return { workspaceId, projectId: p.insertId, userId };
}
const stageOf = (board, step) => board.stages.find(s => s.journey_step === step);
async function dealAt(s, step, title = 'Ross reroof', amount = 980000) {
  const board = await crm.readPipeline(s, {});
  const c = await crm.createContactTx(s, { name: 'Dana Ross' });
  const d = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: stageOf(board, step).id, title, amount_cents: amount });
  return { board, deal: await one('SELECT * FROM crm_opportunities WHERE id=?', [d.id]), contactId: c.id };
}
const move = (s, deal, board, step) => crm.moveOpportunity(s, { opportunity_id: deal.id, stage_id: stageOf(board, step).id, expected_stage_id: deal.stage_id });

test('won creates the job in Sold once; a later journey step moves it, logged as the journey', async () => {
  const s = await scopeFor('a@example.com');
  const { board, deal } = await dealAt(s, 'bid_sent');
  await move(s, deal, board, 'won');
  let job = await one('SELECT * FROM field_jobs WHERE opportunity_id=?', [deal.id]);
  assert.equal(job.status, 'Sold'); assert.equal(Number(job.price_cents), 980000);
  const won = await one('SELECT * FROM crm_opportunities WHERE id=?', [deal.id]);
  await move(s, won, board, 'scheduled');
  job = await one('SELECT * FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(job.status, 'Scheduled'); assert.equal(job.updated_by, 'journey');
  const log = await one("SELECT * FROM field_log WHERE job_id=? AND kind='status' ORDER BY id DESC LIMIT 1", [job.id]);
  assert.equal(log.source, 'journey'); assert.match(log.said, /Sold → Scheduled \(from the CRM: "Ross reroof" moved to Scheduled\)/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE opportunity_id=?', [deal.id])).n), 1);
  const deal2 = await one('SELECT * FROM crm_opportunities WHERE id=?', [deal.id]);
  assert.equal(deal2.stage_id, stageOf(board, 'scheduled').id, 'no loop pulled the deal back to Won');
  assert.ok(deal2.stage_changed_at);
});

test('straight from Bid sent to In progress: job made in Sold, then moved; steps without a Field status never make a job', async () => {
  const s = await scopeFor('b@example.com');
  const { board, deal } = await dealAt(s, 'new_lead');
  await move(s, deal, board, 'contacted');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs')).n), 0, 'contacted makes no job');
  const d1 = await one('SELECT * FROM crm_opportunities WHERE id=?', [deal.id]);
  await move(s, d1, board, 'bid_sent');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs')).n), 0, 'bid_sent makes no job');
  const d2 = await one('SELECT * FROM crm_opportunities WHERE id=?', [deal.id]);
  await move(s, d2, board, 'in_progress');
  assert.equal((await one('SELECT status FROM field_jobs WHERE opportunity_id=?', [deal.id])).status, 'In Progress');
});

test('a pre-sale drag never rewinds a sold job (plan ruling 3)', async () => {
  const s = await scopeFor('c@example.com');
  const { board, deal } = await dealAt(s, 'bid_sent');
  await move(s, deal, board, 'in_progress');
  for (const step of ['visit_scheduled', 'lost']) {
    const d = await one('SELECT * FROM crm_opportunities WHERE id=?', [deal.id]);
    await move(s, d, board, step);
    assert.equal((await one('SELECT status FROM field_jobs WHERE opportunity_id=?', [deal.id])).status, 'In Progress', step);
  }
  const note = await one("SELECT detail FROM crm_activity WHERE action='journey.job_kept' ORDER BY id DESC LIMIT 1");
  assert.match(note.detail, /left at In Progress/);
});

test('a move in a pipeline without journey steps (imported WSG) is a plain move', async () => {
  const s = await scopeFor('d@example.com');
  await crm.ensurePipeline(s);
  const p = await q("INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,'WSG Leads')", [s.workspaceId, s.projectId]);
  const a = await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,'Hot',0,'open')", [s.workspaceId, p.insertId]);
  const b = await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,'Booked',1,'open')", [s.workspaceId, p.insertId]);
  const c = await crm.createContactTx(s, { name: 'Lee' });
  const d = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: a.insertId, title: 'WSG lead' });
  await crm.moveOpportunity(s, { opportunity_id: d.id, stage_id: b.insertId, expected_stage_id: a.insertId });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs')).n), 0);
  assert.equal((await one('SELECT stage_id FROM crm_opportunities WHERE id=?', [d.id])).stage_id, b.insertId);
});

test('a user without jobs.edit cannot move a deal whose job would move; nothing changes', async () => {
  const s = await scopeFor('e@example.com');
  const { board, deal } = await dealAt(s, 'bid_sent');
  await move(s, deal, board, 'won');
  // Same member + field-role setup as test/field.assigned-only.test.js:73-79 (no auth helper exists for it).
  const { hashPassword } = await import('../src/auth.js');
  const userId = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [s.workspaceId, 'rep@example.com', hashPassword('longenough123'), 'Rep', 'member'])).insertId;
  await team.seedDefaultRoles(s); // owner scope: requireAdmin passes
  const crew = await one("SELECT id FROM field_roles WHERE workspace_id=? AND name='Crew'", [s.workspaceId]); // Crew: no jobs.edit (src/field/team.js:51)
  await team.setUserRole(s, { user_id: userId, role_id: crew.id });
  const rep = { ...s, userId };
  const won = await one('SELECT * FROM crm_opportunities WHERE id=?', [deal.id]);
  await assert.rejects(crm.moveOpportunity(rep, { opportunity_id: deal.id, stage_id: stageOf(board, 'scheduled').id, expected_stage_id: won.stage_id }), /jobs\.edit/);
  assert.equal((await one('SELECT stage_id FROM crm_opportunities WHERE id=?', [deal.id])).stage_id, won.stage_id, 'rolled back');
});
