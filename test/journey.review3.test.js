// test/journey.review3.test.js: PR #142 third review. (1) A mapped Marketing Pipeline stage is kind 'open' on live but
// carries journey_step won / review_received: the status follows the step, so a move into "Sale" wins the deal and a
// won deal moved to "Left a Review" (by hand or by the addReview sync) stays won. (2) A status change made by a workflow
// action raises no opportunity_status_changed, so two re-entrant status workflows cannot ping-pong. (3) A deal created
// directly in a won or lost stage starts won or lost. (4) The journey migrations name no charset or collation (PR #144
// rule, test/schema.collation.test.js), so each new string column takes its own table's collation.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { createKey, resetRateLimits } = await import('../src/api/keys.js');
const { tick } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');
const rep = await import('../src/crm/reputation.js');
const wf = await import('../src/crm/workflows.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

async function setup() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'o3@example.com', password: 'longenough123', workspaceName: 'Roof Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CRR', 'acmeroofing.example']);
  const s = { workspaceId, projectId: p.insertId, userId };
  await crm.readPipeline(s, {}); // the Customer journey exists
  return s;
}
// The live shape: the old Marketing Pipeline, every stage kind 'open', mapped by migration 140's name UPDATE.
async function marketing(s) {
  const p = await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [s.workspaceId, s.projectId, 'Marketing Pipeline']);
  const st = {};
  for (const [i, [name, step]] of [['New Lead', 'new_lead'], ['Proposal Sent', 'bid_sent'], ['Sale', 'won'], ['Left a Review', 'review_received']].entries()) {
    st[step] = (await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind, journey_step) VALUES (?,?,?,?, 'open', ?)", [s.workspaceId, p.insertId, name, i, step])).insertId;
  }
  return { id: p.insertId, st };
}
const statusOf = async (id) => (await one('SELECT status FROM crm_opportunities WHERE id=?', [id])).status;

test('blocker: a board move into a mapped "Sale" (kind open, step won) wins the deal; Sale → Left a Review stays won', async () => {
  const s = await setup();
  const m = await marketing(s);
  const c = await crm.createContactTx(s, { name: 'Mapped Lane' });
  const d = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: m.st.bid_sent, title: 'Roof' });
  assert.equal(await statusOf(d.id), 'open');
  await crm.moveOpportunity(s, { opportunity_id: d.id, stage_id: m.st.won, expected_stage_id: m.st.bid_sent });
  assert.equal(await statusOf(d.id), 'won', 'Sale is a won step');
  await crm.moveOpportunity(s, { opportunity_id: d.id, stage_id: m.st.review_received, expected_stage_id: m.st.won });
  assert.equal(await statusOf(d.id), 'won', 'Left a Review never reopens a won deal');
  // The plain (unmapped) stage still follows its own kind: back to Proposal Sent reopens it.
  await crm.moveOpportunity(s, { opportunity_id: d.id, stage_id: m.st.bid_sent, expected_stage_id: m.st.review_received });
  assert.equal(await statusOf(d.id), 'open');
});

test('blocker: the addReview sync moves a won Marketing deal to "Left a Review" and keeps it won', async () => {
  const s = await setup();
  const m = await marketing(s);
  const job = await field.createJobTx(s, { customer_name: 'Review Lane', status: 'Paid' });
  const deal = await one('SELECT id FROM crm_opportunities WHERE id=(SELECT opportunity_id FROM field_jobs WHERE id=?)', [job.id]);
  await q("UPDATE crm_opportunities SET stage_id=?, status='won' WHERE id=?", [m.st.won, deal.id]);
  await rep.addReview(s, { author: 'Review L.', rating: 5, body: 'Great roof', contact_id: String(job.contact_id) });
  const row = await one('SELECT stage_id, status FROM crm_opportunities WHERE id=?', [deal.id]);
  assert.equal(Number(row.stage_id), Number(m.st.review_received), 'the sync moved it (the fixture bites)');
  assert.equal(row.status, 'won', 'a review never reopens a won deal');
});

test('a deal created directly in a won or lost stage starts won or lost (board, GHL create, job create)', async () => {
  const s = await setup();
  const m = await marketing(s);
  const board = await crm.readPipeline(s, {});
  const st = (k) => board.stages.find(x => x.journey_step === k);
  const c = await crm.createContactTx(s, { name: 'Direct Lane' });
  const won = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: st('won').id, title: 'Won now' });
  assert.equal(await statusOf(won.id), 'won');
  const lost = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: st('lost').id, title: 'Lost now' });
  assert.equal(await statusOf(lost.id), 'lost');
  const sale = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: m.st.won, title: 'Sale now' });
  assert.equal(await statusOf(sale.id), 'won', 'a mapped Sale stage (kind open) follows its step');
  const open = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: st('contacted').id, title: 'Open now' });
  assert.equal(await statusOf(open.id), 'open');
  // GHL-compatible create into Sale.
  const key = `Bearer ${(await createKey({ workspaceId: s.workspaceId, userId: s.userId, scopes: ['read', 'run', 'write'] })).raw}`;
  const r = await app.inject({ method: 'POST', url: '/api/v1/ghl/opportunities/', headers: { authorization: key, 'content-type': 'application/json' }, payload: { locationId: String(s.projectId), contactId: String(c.id), name: 'GHL sale', pipelineStageId: String(m.st.won) } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().opportunity.status, 'won');
  assert.equal(await statusOf(Number(r.json().opportunity.id)), 'won');
  // A job created Scheduled makes its deal at the scheduled step, won.
  const job = await field.createJobTx(s, { customer_name: 'Sched Lane', status: 'Scheduled' });
  const jd = await one('SELECT o.status, s.journey_step FROM field_jobs j JOIN crm_opportunities o ON o.id=j.opportunity_id JOIN crm_stages s ON s.id=o.stage_id WHERE j.id=?', [job.id]);
  assert.equal(jd.journey_step, 'scheduled'); assert.equal(jd.status, 'won');
});

// Only workflow jobs run (a queued webhook or email job never does).
const parkOutbound = () => q("UPDATE jobs SET state='done', active_dedupe_key=NULL WHERE type IN ('crm_webhook_deliver','crm_doc_email') AND state='queued'");
async function drain(rounds = 8) {
  for (let i = 0; i < rounds; i++) { await parkOutbound(); const r = await tick({ budgetMs: 10000, limit: 50 }); if (!r.ran) break; }
  await parkOutbound();
}
async function flow(s, name, filters, stageId) {
  const w = await wf.createWorkflow(s, { name });
  await wf.saveDraft(s, { workflow_id: w.id, allow_reentry: 1, definition: { trigger: { type: 'opportunity_status_changed', filters }, steps: [{ id: 'm', type: 'create_update_opportunity', config: { stage_id: String(stageId), title: 'Loop' } }] } });
  await wf.publish(s, { workflow_id: w.id });
  return w.id;
}

test('a workflow-made status change raises no opportunity_status_changed: two re-entrant opposite workflows stay bounded', async () => {
  const s = await setup();
  const board = await crm.readPipeline(s, {});
  const st = (k) => board.stages.find(x => x.journey_step === k);
  // "Reopened" moves the open deal to Won; "Won" files a new deal in Won. Before the fix each won raised a new event.
  await flow(s, 'Reopened', { status: 'open' }, st('won').id);
  await flow(s, 'Won', { status: 'won' }, st('won').id);
  const c = await crm.createContactTx(s, { name: 'Loop Lane' });
  const d = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: st('won').id, title: 'Start' });
  assert.equal(await statusOf(d.id), 'won');
  await crm.moveOpportunity(s, { opportunity_id: d.id, stage_id: st('contacted').id, expected_stage_id: st('won').id }); // a person reopens it
  await drain();
  const events = await q("SELECT payload FROM crm_workflow_events WHERE workspace_id=? AND event_type='opportunity_status_changed'", [s.workspaceId]);
  assert.equal(events.length, 1, `only the person's reopen raised the event: ${events.map(e => e.payload).join(' | ')}`);
  const runs = await q('SELECT w.name FROM crm_workflow_runs r JOIN crm_workflows w ON w.id=r.workflow_id WHERE r.workspace_id=?', [s.workspaceId]);
  assert.deepEqual(runs.map(r => r.name), ['Reopened'], 'the workflow ran once and its won did not enroll the other');
  assert.equal(await statusOf(d.id), 'won', 'the workflow move still set the status');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_opportunities WHERE workspace_id=?', [s.workspaceId])).n), 1);
  // A person's status change still raises the event (the fixture bites both ways).
  const depth = await import('../src/crm/depth.js');
  await depth.setDealStatus(s, { opportunity_id: d.id, status: 'open' });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE workspace_id=? AND event_type='opportunity_status_changed'", [s.workspaceId])).n), 2);
});

test('the journey migrations (140, 141) name no charset or collation', () => {
  const dir = path.resolve(import.meta.dirname, '../migrations');
  for (const f of ['140_journey.sql', '141_report_creator.sql']) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\s*--.*$/gm, '');
    assert.doesNotMatch(sql, /\b(?:CHARSET|CHARACTER\s+SET|COLLATE)\b/i, `${f} must let its columns inherit the table collation`);
  }
});

// Each information_schema read names one table as a constant (a COLUMNS/TABLES join on TABLE_NAME makes MariaDB fill
// COLUMNS for every database on the server; see 142's header).
test("the journey columns carry their own table's collation in the migrated database", async () => {
  for (const [t, c] of [['crm_stages', 'journey_step'], ['crm_pipelines', 'book']]) {
    const col = await one(`SELECT COLLATION_NAME AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${t}' AND COLUMN_NAME = '${c}'`);
    const tab = await one(`SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${t}'`);
    assert.ok(col?.k, `${t}.${c} exists and has a collation`);
    assert.equal(col.k, tab?.k, `${t}.${c} matches its table's collation`);
  }
});
