// test/journey.migration.test.js: migration 140 data statements (replayed on fixtures) and the default pipeline.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool, isResumable } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const { JOURNEYS } = await import('../src/journey.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

const FILE = path.resolve(import.meta.dirname, '../migrations/140_journey.sql');
const SQL = fs.readFileSync(FILE, 'utf8');
// Same split as src/db.js; ALTERs already ran when the test DB migrated, the data statements are replayed here.
const dataStatements = () => SQL.split(/;\s*(?:\r?\n|$)/).map(s => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean).filter(s => !/^ALTER\s/i.test(s));
async function replay() { for (const s of dataStatements()) await q(s); }

async function project(email, domain) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, domain, domain]);
  return { workspaceId, projectId: p.insertId, userId };
}
async function oldPipeline(s, name, stages) {
  const p = await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [s.workspaceId, s.projectId, name]);
  for (const [i, st] of stages.entries()) await q('INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,?,?,?)', [s.workspaceId, p.insertId, st, i, st === 'Sale' ? 'won' : 'open']);
  return p.insertId;
}

test('140 is resumable and adds the columns', async () => {
  assert.equal(isResumable(SQL, '140_journey.sql'), true);
  for (const [t, c] of [['crm_stages', 'journey_step'], ['crm_pipelines', 'is_default'], ['crm_pipelines', 'book'], ['crm_opportunities', 'stage_changed_at'], ['crm_reviews', 'contact_id']]) {
    const r = await one('SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?', [t, c]);
    assert.equal(Number(r.n), 1, `${t}.${c}`);
  }
});

test('data statements: one Customer journey per project with its book, old default mapped by name, imported pipelines untouched, replay is a no-op', async () => {
  const roof = await project('r@example.com', 'acmeroofing.example');
  const realty = await project('m@example.com', 'acmeproperty.example');
  const mkt = await oldPipeline(roof, 'Marketing Pipeline', ['New Lead', 'Hot Lead', 'New Booking', 'Visit Attended', 'Sale', 'Left a Review']);
  const wsg = await oldPipeline(roof, 'WSG Leads', ['New Lead', 'Sale']); // a later (imported) pipeline: never mapped
  const deal = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [roof.workspaceId, roof.projectId, 'Dana']);
  const st = await one('SELECT id FROM crm_stages WHERE pipeline_id=? ORDER BY position LIMIT 1', [mkt]);
  await q('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title) VALUES (?,?,?,?,?)', [roof.workspaceId, roof.projectId, deal.insertId, st.id, 'Old deal']);
  await q('UPDATE crm_opportunities SET stage_changed_at=NULL');
  await replay();
  const pipes = await q('SELECT * FROM crm_pipelines WHERE is_default=1 ORDER BY project_id');
  assert.equal(pipes.length, 2);
  assert.deepEqual(pipes.map(p => [p.name, p.book]), [['Customer journey', 'roofing'], ['Customer journey', 'realty']]);
  const roofStages = await q('SELECT name, kind, journey_step, position FROM crm_stages WHERE pipeline_id=? ORDER BY position', [pipes[0].id]);
  assert.deepEqual(roofStages.map(s => s.journey_step), JOURNEYS.roofing.map(s => s.key));
  assert.deepEqual(roofStages.map(s => s.name), JOURNEYS.roofing.map(s => s.label), 'SQL names = src/journey.js labels');
  assert.deepEqual(roofStages.map(s => s.kind), JOURNEYS.roofing.map(s => s.stageKind));
  const realtyStages = await q('SELECT journey_step FROM crm_stages WHERE pipeline_id=? ORDER BY position', [pipes[1].id]);
  assert.deepEqual(realtyStages.map(s => s.journey_step), JOURNEYS.realty.map(s => s.key));
  const mapped = Object.fromEntries((await q('SELECT name, journey_step FROM crm_stages WHERE pipeline_id=?', [mkt])).map(s => [s.name, s.journey_step]));
  assert.deepEqual(mapped, { 'New Lead': 'new_lead', 'Hot Lead': null, 'New Booking': null, 'Visit Attended': 'visit_scheduled', Sale: 'won', 'Left a Review': 'review_received' });
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_stages WHERE pipeline_id=? AND journey_step IS NOT NULL', [wsg])).n, 0, 'imported pipeline left as is');
  assert.ok((await one('SELECT stage_changed_at FROM crm_opportunities')).stage_changed_at, 'backfilled');
  const before = Number((await one('SELECT COUNT(*) AS n FROM crm_stages')).n);
  await replay();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_stages')).n), before, 'replay adds nothing');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pipelines WHERE is_default=1')).n), 2);
});

test('ensurePipeline: a new project gets the Customer journey; readPipeline opens on it with steps, phone and book', async () => {
  const s = await project('n@example.com', 'acmeroofing.example');
  const id = await crm.ensurePipeline(s);
  assert.equal(await crm.ensurePipeline(s), id, 'idempotent');
  const pipes = await crm.listPipelines(s);
  assert.equal(pipes.length, 1); assert.equal(pipes[0].name, 'Customer journey'); assert.equal(Number(pipes[0].is_default), 1);
  const c = await crm.createContactTx(s, { name: 'Dana Ross', phone: '859-555-0101' });
  const board = await crm.readPipeline(s, {});
  assert.equal(board.book, 'roofing');
  assert.equal(board.stages[0].journey_step, 'new_lead');
  await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: board.stages[0].id, title: 'Roof leak' });
  const again = await crm.readPipeline(s, {});
  assert.equal(again.items[0].contact_phone, '859-555-0101');
  assert.ok(again.items[0].stage_changed_at, 'new deals stamp stage_changed_at');
});
