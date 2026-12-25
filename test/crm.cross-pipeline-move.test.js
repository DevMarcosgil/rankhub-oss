// test/crm.cross-pipeline-move.test.js — Cross-pipeline move fix (2026-12-20, Marcos approved).
// The Bulk Actions option "Move to a stage in another pipeline" rendered NO target-pipeline selector and its
// stage list held only the current pipeline's stages, so the live 18→6 cleanup merges were impossible in the UI.
// This suite pins the fixed behaviour:
//  1) bulk op 'pipeline' with an explicit target_pipeline_id moves deals into that pipeline's stage, atomically,
//     returns per-deal results, and writes the stage-move log;
//  2) a stage that is not in the named target pipeline is refused and nothing moves;
//  3) the mover needs EDIT on both the source and the target pipeline (view on either blocks, nothing moves);
//  4) moving into a won-kind stage sets the deal status, like a single-deal move does;
//  5) the same-pipeline bulk 'move' op still works (regression);
//  6) the Bulk tab form carries a target-pipeline selector and the target pipelines' stages.
process.env.CRM_STAGE_MOVE_LOG = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const dw = await import('../src/crm/deals-w12.js');
const pw = await import('../src/crm/pipelines-w13.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `xmove${seq}@example.com`, password: 'longenough123', workspaceName: `XMove ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `xmove${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  return { workspaceId, projectId, userId, scope, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function member(t, name = 'Morgan Member') {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `xmovem${seq}@example.com`, name, hashPassword('longenough123'), 'member'])).insertId);
  return { id, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: id, role: 'member' } };
}
const stagesOf = (t, pid) => q('SELECT id, name, kind FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id', [t.workspaceId, pid]);
async function setup(t) {
  const src = await crm.ensurePipeline(t.scope);
  const tgt = await crm.createPipeline(t.scope, { name: 'Target Pipe' });
  const c = await crm.createContactTx(t.scope, { name: 'Mover Client' });
  const srcStages = await stagesOf(t, src);
  const mk = async (title) => (await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: srcStages[0].id, title, amount_cents: 5000 })).id;
  return { src, tgt, srcStages, tgtStages: await stagesOf(t, tgt.id), mk };
}
const stageOf = async (dealId) => Number((await q('SELECT stage_id FROM crm_opportunities WHERE id=?', [dealId]))[0].stage_id);

test('bulk pipeline move: deals land in the target stage, per-deal results returned, stage-move log written, re-read persists', async () => {
  const t = await workspace(); const { src, tgt, tgtStages, mk } = await setup(t);
  const d1 = await mk('Move One'); const d2 = await mk('Move Two');
  const out = await dw.bulkDeals(t.scope, { op: 'pipeline', ids: [d1, d2], stage_id: tgtStages[1].id, target_pipeline_id: tgt.id });
  assert.equal(out.changed, 2);
  assert.ok(Array.isArray(out.results), 'per-deal results are returned');
  assert.deepEqual(out.results.map(r => [r.id, r.moved, r.from_pipeline_id, r.to_pipeline_id]), [[d1, true, src, tgt.id], [d2, true, src, tgt.id]]);
  assert.equal(await stageOf(d1), tgtStages[1].id); assert.equal(await stageOf(d2), tgtStages[1].id);
  const board = await crm.readPipeline(t.scope, { pipeline_id: tgt.id });
  assert.deepEqual(board.items.map(d => d.id).sort(), [d1, d2].sort(), 'the target pipeline board holds the deals on re-read');
  const log = await q('SELECT opportunity_id, from_stage_id, to_stage_id, source FROM crm_opportunity_stage_moves WHERE workspace_id=? ORDER BY opportunity_id', [t.workspaceId]);
  assert.equal(log.length, 2, 'one stage-move log row per deal');
  assert.ok(log.every(r => r.source === 'bulk' && Number(r.to_stage_id) === Number(tgtStages[1].id)));
});

test('a stage that is not in the named target pipeline is refused and nothing moves', async () => {
  const t = await workspace(); const { srcStages, tgt, mk } = await setup(t);
  const d1 = await mk('Stay Put');
  await assert.rejects(() => dw.bulkDeals(t.scope, { op: 'pipeline', ids: [d1], stage_id: srcStages[1].id, target_pipeline_id: tgt.id }), /not in the target pipeline/);
  assert.equal(await stageOf(d1), srcStages[0].id, 'the deal did not move');
  await assert.rejects(() => dw.bulkDeals(t.scope, { op: 'pipeline', ids: [d1], stage_id: srcStages[0].id, target_pipeline_id: 99999999 }), /Target pipeline not found/);
  assert.equal(await stageOf(d1), srcStages[0].id);
});

test('edit is required on BOTH pipelines: view on the target blocks, view on the source blocks', async () => {
  const t = await workspace(); const { src, tgt, tgtStages, mk } = await setup(t);
  const m = await member(t);
  const d1 = await mk('Guarded');
  // member: edit on source, view on target → blocked by the target
  await pw.savePipelineAccess(t.scope, { pipeline_id: src, share_mode: 'all', default_level: 'view', users: [{ user_id: m.id, level: 'edit' }] });
  await pw.savePipelineAccess(t.scope, { pipeline_id: tgt.id, share_mode: 'all', default_level: 'view', users: [] });
  await assert.rejects(() => dw.bulkDeals(m.scope, { op: 'pipeline', ids: [d1], stage_id: tgtStages[0].id, target_pipeline_id: tgt.id }), /view only|403/);
  assert.notEqual(await stageOf(d1), tgtStages[0].id, 'nothing moved');
  // member: view on source, edit on target → blocked by the source
  await pw.savePipelineAccess(t.scope, { pipeline_id: src, share_mode: 'all', default_level: 'view', users: [] });
  await pw.savePipelineAccess(t.scope, { pipeline_id: tgt.id, share_mode: 'all', default_level: 'view', users: [{ user_id: m.id, level: 'edit' }] });
  await assert.rejects(() => dw.bulkDeals(m.scope, { op: 'pipeline', ids: [d1], stage_id: tgtStages[0].id, target_pipeline_id: tgt.id }), /view only|403/);
  assert.notEqual(await stageOf(d1), tgtStages[0].id, 'nothing moved');
  // member: edit on both → the move runs
  await pw.savePipelineAccess(t.scope, { pipeline_id: src, share_mode: 'all', default_level: 'view', users: [{ user_id: m.id, level: 'edit' }] });
  const out = await dw.bulkDeals(m.scope, { op: 'pipeline', ids: [d1], stage_id: tgtStages[0].id, target_pipeline_id: tgt.id });
  assert.equal(out.changed, 1);
  assert.equal(await stageOf(d1), tgtStages[0].id);
});

test('moving into a won-kind stage of the target pipeline sets the deal status, like a single move', async () => {
  const t = await workspace(); const { tgt, tgtStages, mk } = await setup(t);
  const won = tgtStages.find(s => s.kind === 'won');
  assert.ok(won, 'the seeded target pipeline has a won stage');
  const d1 = await mk('Winner');
  await dw.bulkDeals(t.scope, { op: 'pipeline', ids: [d1], stage_id: won.id, target_pipeline_id: tgt.id });
  const row = (await q('SELECT status FROM crm_opportunities WHERE id=?', [d1]))[0];
  assert.equal(row.status, 'won');
});

test('regression: the same-pipeline bulk move op still works', async () => {
  const t = await workspace(); const { srcStages, mk } = await setup(t);
  const d1 = await mk('Local Move');
  const out = await dw.bulkDeals(t.scope, { op: 'move', ids: [d1], stage_id: srcStages[1].id });
  assert.equal(out.changed, 1);
  assert.equal(await stageOf(d1), srcStages[1].id);
});

test('bulk tab form: a target-pipeline selector and every pipeline\'s stages are on the form', async () => {
  const t = await workspace(); const { tgt, tgtStages, mk } = await setup(t);
  await mk('Form Deal');
  const page = await t.b.get(`/crm/opportunities?project=${t.projectId}&tab=bulk`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /name="target_pipeline_id"/, 'target pipeline selector is rendered');
  assert.match(page.body, new RegExp(`<option value="${tgt.id}"[^>]*>Target Pipe</option>`), 'the target pipeline is an option');
  for (const s of tgtStages) assert.match(page.body, new RegExp(`data-pipeline="${tgt.id}"[^>]*>${s.name}</option>`), `stage ${s.name} is offered, tagged with its pipeline`);
  assert.match(page.body, /crm-bulk-pipeline\.js/, 'the script that filters stages by target pipeline is loaded');
});
