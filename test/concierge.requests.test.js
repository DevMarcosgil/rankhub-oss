// test/concierge.requests.test.js — Concierge Plan A: requests on a move and the one Concierge job they become (spec
// Flows 2 and 4). Every name is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const crm = await import('../src/crm/store.js');
const { journeyPipelineIn } = await import('../src/journey-sync.js');
const moves = await import('../src/concierge/moves.js');
const requests = await import('../src/concierge/requests.js');
const { world, baseMove } = await import('./concierge.fixtures.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

const jobsOf = (w) => q('SELECT * FROM field_jobs WHERE project_id=? ORDER BY id', [w.repair]);

test('the first accepted request makes one Concierge job on the Refer deal; the second request reuses it', async () => {
  const w = await world();
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const a = await requests.fileRequest(w.referrer, { move_id: id, kind: 'single', title: 'Fix the gate latch' });
  const b = await requests.fileRequest(w.provider, { move_id: id, kind: 'single', title: 'Replace the porch light' });
  assert.equal((await one('SELECT submitted_by FROM concierge_requests WHERE id=?', [a.id])).submitted_by, 'referrer');
  assert.equal((await one('SELECT submitted_by, project_id FROM concierge_requests WHERE id=?', [b.id])).submitted_by, 'provider');
  assert.equal(Number((await one('SELECT project_id FROM concierge_requests WHERE id=?', [a.id])).project_id), w.repair, 'a request belongs to the provider project');
  assert.deepEqual((await q('SELECT text, status, source FROM concierge_request_items WHERE request_id=?', [a.id])).map((i) => [i.text, i.status, i.source]), [['Fix the gate latch', 'proposed', 'typed']]);
  assert.equal((await jobsOf(w)).length, 0, 'filing makes no job');
  const ra = await requests.acceptRequest(w.provider, { request_id: a.id });
  const m = await one('SELECT * FROM concierge_moves WHERE id=?', [id]);
  const jobs = await jobsOf(w);
  assert.equal(jobs.length, 1);
  assert.equal(Number(m.job_id), Number(jobs[0].id));
  assert.equal(ra.job_id, Number(jobs[0].id));
  assert.equal(jobs[0].type, 'Concierge');
  assert.equal(jobs[0].address, '100 Fixture Lane');
  assert.equal(Number(jobs[0].contact_id), Number(m.provider_contact_id));
  assert.equal(Number(jobs[0].opportunity_id), Number(m.provider_opportunity_id), 'the job links the deal Refer made');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [w.repair])).n), 1, 'no second deal');
  await requests.acceptRequest(w.provider, { request_id: b.id });
  assert.equal((await jobsOf(w)).length, 1, 'the second request goes on the same job');
  assert.equal((await one('SELECT status FROM concierge_requests WHERE id=?', [b.id])).status, 'accepted');
  await assert.rejects(requests.acceptRequest(w.provider, { request_id: b.id }), (e) => e.statusCode === 409);
  await assert.rejects(requests.acceptRequest(w.referrer, { request_id: a.id }), (e) => e.statusCode === 404, 'the realty project owns no request');
});

test('inspection: no report is 400, a report of another project is 404, the provider files it with its own; a referrer cannot yet', async () => {
  const w = await world();
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  await assert.rejects(requests.fileRequest(w.provider, { move_id: id, kind: 'inspection', title: 'Inspection repairs' }), (e) => e.statusCode === 400 && /inspection report/.test(e.message));
  const doc = async (projectId) => Number((await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,NULL,'inspection.pdf','application/pdf',1024,?,?,'team')", [w.workspaceId, projectId, 'a'.repeat(64), `fixture/${projectId}/inspection.pdf`])).insertId);
  const foreign = await doc(w.realty);
  await assert.rejects(requests.fileRequest(w.provider, { move_id: id, kind: 'inspection', title: 'Inspection repairs', document_id: foreign }), (e) => e.statusCode === 404);
  const own = await doc(w.repair);
  const r = await requests.fileRequest(w.provider, { move_id: id, kind: 'inspection', title: 'Inspection repairs', document_id: own });
  const row = await one('SELECT kind, document_id FROM concierge_requests WHERE id=?', [r.id]);
  assert.equal(row.kind, 'inspection');
  assert.equal(Number(row.document_id), own);
  assert.equal(r.items, 0, 'repairs come from the report later (typed now, AI in Plan C)');
  await assert.rejects(requests.fileRequest(w.referrer, { move_id: id, kind: 'inspection', title: 'Report', document_id: own }), (e) => e.statusCode === 400);
});

test('several repairs: one per line; an empty list is 400; warranty waits for Plan B; a cancelled move takes no request', async () => {
  const w = await world();
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const r = await requests.fileRequest(w.referrer, { move_id: id, kind: 'multi', title: 'Before closing', items: 'Patch hall drywall\n\n  Rehang back door  \nCaulk tub', urgency: 'emergency' });
  assert.deepEqual((await q('SELECT seq, text FROM concierge_request_items WHERE request_id=? ORDER BY seq', [r.id])).map((i) => [Number(i.seq), i.text]), [[1, 'Patch hall drywall'], [2, 'Rehang back door'], [3, 'Caulk tub']]);
  assert.equal((await one('SELECT urgency FROM concierge_requests WHERE id=?', [r.id])).urgency, 'emergency');
  await assert.rejects(requests.fileRequest(w.referrer, { move_id: id, kind: 'multi', title: 'Empty', items: ' \n ' }), (e) => e.statusCode === 400);
  await assert.rejects(requests.fileRequest(w.referrer, { move_id: id, kind: 'warranty', title: 'Leak again' }), /Plan B/);
  await assert.rejects(requests.fileRequest(w.referrer, { move_id: id, kind: 'single', title: 'Asap', urgency: 'tomorrow' }), /Urgency/);
  const m = await one('SELECT revision FROM concierge_moves WHERE id=?', [id]);
  await moves.cancelMove(w.referrer, { move_id: id, revision: m.revision, reason: 'Deal fell through' });
  await assert.rejects(requests.fileRequest(w.referrer, { move_id: id, kind: 'single', title: 'Late ask' }), (e) => e.statusCode === 409);
  assert.equal((await one('SELECT status FROM concierge_requests WHERE id=?', [r.id])).status, 'cancelled', 'cancel closed the open request');
});

test('review focus 3: the Refer deal was moved to Won by hand (the CRM made its job): accepting adopts that job, no second job, no 409', async () => {
  const w = await world();
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const m = await one('SELECT * FROM concierge_moves WHERE id=?', [id]);
  const pipe = await crm.tx((db) => journeyPipelineIn(db, w.provider));
  const won = await one("SELECT id FROM crm_stages WHERE pipeline_id=? AND journey_step='won'", [pipe.id]);
  const deal = await one('SELECT stage_id FROM crm_opportunities WHERE id=?', [m.provider_opportunity_id]);
  await crm.moveOpportunity(w.provider, { opportunity_id: m.provider_opportunity_id, stage_id: won.id, expected_stage_id: deal.stage_id });
  const before = await jobsOf(w);
  assert.equal(before.length, 1, 'the won deal made its job (src/journey-sync.js afterDealMove)');
  const r = await requests.fileRequest(w.referrer, { move_id: id, kind: 'single', title: 'Fix the gate latch' });
  const acc = await requests.acceptRequest(w.provider, { request_id: r.id });
  assert.equal(acc.job_id, Number(before[0].id));
  assert.equal((await jobsOf(w)).length, 1);
  assert.match((await one("SELECT text FROM concierge_move_log WHERE move_id=? AND kind='request' AND text LIKE 'Linked%'", [id])).text, /Linked to job/);
});

test('review focus 1: a strict Roofing Books Type list without Concierge still takes the Concierge job', async () => {
  const w = await world();
  await q('INSERT INTO field_sync_settings (workspace_id, project_id, lists) VALUES (?,?,?)', [w.workspaceId, w.repair, JSON.stringify({ master: { type: { values: ['Repair', 'Reroof', 'Warranty'], strict: true } } })]);
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const r = await requests.fileRequest(w.referrer, { move_id: id, kind: 'single', title: 'Fix the gate latch' });
  await requests.acceptRequest(w.provider, { request_id: r.id });
  assert.equal((await jobsOf(w))[0].type, 'Concierge');
});

test('declining a request cancels it and declines its waiting repairs; lists and reads are the provider\'s', async () => {
  const w = await world();
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const r = await requests.fileRequest(w.referrer, { move_id: id, kind: 'multi', title: 'List', items: 'One\nTwo' });
  assert.deepEqual((await requests.listRequests(w.provider, {})).map((x) => x.id), [r.id]);
  assert.equal((await requests.readRequest(w.provider, r.id)).items.length, 2);
  await assert.rejects(requests.readRequest(w.referrer, r.id), (e) => e.statusCode === 404);
  await requests.declineRequest(w.provider, { request_id: r.id, reason: 'Outside our service area' });
  assert.equal((await one('SELECT status FROM concierge_requests WHERE id=?', [r.id])).status, 'cancelled');
  assert.deepEqual((await q('SELECT status, route FROM concierge_request_items WHERE request_id=?', [r.id])).map((i) => [i.status, i.route]), [['declined', 'declined'], ['declined', 'declined']]);
  assert.match((await one("SELECT text FROM concierge_move_log WHERE move_id=? AND text LIKE '%declined%'", [id])).text, /Outside our service area/);
  await assert.rejects(requests.acceptRequest(w.provider, { request_id: r.id }), (e) => e.statusCode === 409);
  assert.deepEqual(await requests.listRequests(w.provider, {}), [], 'open requests only by default');
  assert.equal((await requests.listRequests(w.provider, { status: 'all' })).length, 1);
});
