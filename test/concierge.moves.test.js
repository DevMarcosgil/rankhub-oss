// test/concierge.moves.test.js — Concierge Plan A: Refer (one transaction: move + provider contact + deal), the two
// sides of a move, revision-checked writes, same-workspace only. Every name is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const crm = await import('../src/crm/store.js');
const { journeyPipelineIn } = await import('../src/journey-sync.js');
const moves = await import('../src/concierge/moves.js');
const { world, member, baseMove } = await import('./concierge.fixtures.js');
const { saveBranding } = await import('../src/field/settings.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

const providerContacts = (w) => q('SELECT * FROM crm_contacts WHERE project_id=? ORDER BY id', [w.repair]);
const count = async (sql, args = []) => Number((await one(sql, args)).n);

test('refer: one move, the client as a provider contact (source concierge), a deal at the first step, a created log line', async () => {
  const w = await world();
  const made = await moves.referMove(w.referrer, baseMove(w));
  const m = await one('SELECT * FROM concierge_moves WHERE id=?', [made.id]);
  assert.equal(Number(m.from_project_id), w.realty);
  assert.equal(Number(m.to_project_id), w.repair);
  assert.equal(Number(m.to_workspace_id), w.workspaceId);
  assert.equal(Number(m.referrer_user_id), w.userId);
  assert.equal(m.stage, 'post_inspection');
  assert.equal(m.status, 'open');
  assert.equal(Number(m.revision), 1);
  assert.equal(m.portal_token, null, 'a move starts with no portal link: Plan B mints one, hashed (migration 253)');
  assert.equal(m.portal_token_hash, null);
  assert.equal(m.cobrand_name, 'Test Gil Realty', 'no brand profile: the referring project name');
  const pc = await providerContacts(w);
  assert.equal(pc.length, 1);
  assert.equal(pc[0].email, 'pat@client.example');
  assert.equal(pc[0].name, 'Pat Placeholder');
  assert.equal(pc[0].source, 'concierge: Test Gil Realty');
  assert.equal(Number(m.provider_contact_id), Number(pc[0].id));
  const deal = await one('SELECT o.*, s.journey_step FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id WHERE o.id=?', [m.provider_opportunity_id]);
  assert.equal(Number(deal.project_id), w.repair);
  assert.equal(deal.journey_step, 'new_lead');
  assert.equal(deal.title, 'Move: 100 Fixture Lane');
  const log = await q('SELECT kind, text FROM concierge_move_log WHERE move_id=?', [m.id]);
  assert.deepEqual(log.map((l) => l.kind), ['created']);
  assert.match(log[0].text, /Test Gil Realty.*Test Property Repair/);
});

test('refer is one transaction: a refusal after the provider contact was made leaves nothing behind', async () => {
  const w = await world();
  await assert.rejects(moves.referMove(w.referrer, baseMove(w, { stage: '' })), /Pick a stage/);
  assert.equal((await providerContacts(w)).length, 0, 'the provider contact rolled back');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [w.repair]), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM concierge_moves'), 0);
});

test('the referring deal sets the stage: under contract becomes post-inspection, listed becomes pre-listing', async () => {
  const w = await world();
  const pipe = await crm.tx((db) => journeyPipelineIn(db, w.referrer));
  const stageOf = async (step) => (await one('SELECT id FROM crm_stages WHERE pipeline_id=? AND journey_step=?', [pipe.id, step])).id;
  const uc = await crm.createOpportunityTx(w.referrer, { contact_id: w.client.id, stage_id: await stageOf('under_contract'), title: 'Buy 100 Fixture Lane' });
  const a = await moves.referMove(w.referrer, baseMove(w, { stage: '', opportunity_id: uc.id }));
  assert.equal((await one('SELECT stage FROM concierge_moves WHERE id=?', [a.id])).stage, 'post_inspection');
  const ls = await crm.createOpportunityTx(w.referrer, { contact_id: w.client.id, stage_id: await stageOf('listed_or_showing'), title: 'Sell 100 Fixture Lane' });
  const b = await moves.referMove(w.referrer, baseMove(w, { stage: '', opportunity_id: ls.id, address: '102 Fixture Lane' }));
  assert.equal((await one('SELECT stage FROM concierge_moves WHERE id=?', [b.id])).stage, 'pre_listing');
  await assert.rejects(moves.referMove(w.referrer, baseMove(w, { opportunity_id: 999999 })), /Deal not found/);
});

test('review focus 2: the client email in the provider project is reused when live, followed when merged, refused when deleted', async () => {
  const w = await world();
  const existing = await crm.createContactTx(w.provider, { name: 'Pat P.', email: 'pat@client.example' });
  const a = await moves.referMove(w.referrer, baseMove(w));
  assert.equal(Number((await one('SELECT provider_contact_id FROM concierge_moves WHERE id=?', [a.id])).provider_contact_id), Number(existing.id));
  const target = await crm.createContactTx(w.provider, { name: 'Pat Merged', email: 'pat.merged@client.example' });
  await q('UPDATE crm_contacts SET merged_into_id=? WHERE id=?', [target.id, existing.id]);
  const b = await moves.referMove(w.referrer, baseMove(w, { address: '102 Fixture Lane' }));
  assert.equal(Number((await one('SELECT provider_contact_id FROM concierge_moves WHERE id=?', [b.id])).provider_contact_id), Number(target.id), 'a merged contact leads to its survivor');
  await q('UPDATE crm_contacts SET merged_into_id=NULL, deleted_at=NOW() WHERE id=?', [existing.id]);
  await assert.rejects(moves.referMove(w.referrer, baseMove(w, { address: '104 Fixture Lane' })), (e) => e.statusCode === 409 && /deleted contact/.test(e.message));
  assert.equal((await providerContacts(w)).length, 2, 'no third contact was made');
  assert.equal(await count('SELECT COUNT(*) AS n FROM concierge_moves'), 2);
});

test('sides: an outsider gets 404; a member who did not refer sees nothing on the realty side; the provider side needs jobs.view', async () => {
  const w = await world();
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const other = await world({ email: 'other@concierge.example' });
  await assert.rejects(moves.readMove(other.referrer, id), /Move not found/);
  await assert.rejects(moves.readMove(other.provider, id), /Move not found/);
  const agent = await member(w, 'agent2@concierge.example');
  await assert.rejects(moves.readMove({ workspaceId: w.workspaceId, projectId: w.realty, userId: agent }, id), /Move not found/, 'not the referrer, not an owner');
  assert.equal((await moves.readMove({ workspaceId: w.workspaceId, projectId: w.repair, userId: agent }, id)).side, 'provider', 'a member keeps jobs.view (workspace fallback)');
  const blind = await member(w, 'noview@concierge.example', { permissions: ['documents.view'] });
  await assert.rejects(moves.readMove({ workspaceId: w.workspaceId, projectId: w.repair, userId: blind }, id), /Move not found/);
  assert.equal((await moves.readMove(w.referrer, id)).side, 'referrer');
  const lists = await moves.listMoves(w.referrer, {});
  assert.deepEqual(lists.referred.map((m) => m.id), [id]);
  assert.deepEqual((await moves.listMoves(w.provider, {})).received.map((m) => m.id), [id]);
  assert.deepEqual((await moves.listMoves({ workspaceId: w.workspaceId, projectId: w.realty, userId: agent }, {})).referred, [], 'a member sees only the moves it referred');
});

test('the referrer sees status only: no job, contact, catalog, money, proposal, invoice or portal column', async () => {
  const w = await world();
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const r = await moves.readMove(w.referrer, id);
  const keys = [...JSON.stringify(r).matchAll(/"([a-z_]+)":/g)].map((k) => k[1]);
  const bad = keys.filter((k) => /cents|price|catalog|proposal|invoice|job_id|provider_|contact|portal|qty|amount|notes/.test(k));
  assert.deepEqual(bad, [], `referrer view carries ${bad.join(', ')}`);
  const p = await moves.readMove(w.provider, id);
  assert.equal(p.side, 'provider');
  assert.ok('provider_contact_id' in p.move && 'job_id' in p.move);
  assert.ok(!('portal_token' in p.move), 'the portal link is Plan B');
});

test('writes are revision-checked; dates log what changed; the stage is the provider\'s; a referrer cancels before work', async () => {
  const w = await world();
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  await assert.rejects(moves.setDates(w.referrer, { move_id: id, revision: 7, closing_date: '2026-11-25' }), (e) => e.statusCode === 409);
  const d = await moves.setDates(w.referrer, { move_id: id, revision: 1, closing_date: '2026-11-25', possession_date: '' });
  assert.deepEqual(d.changed, ['closing_date', 'possession_date']);
  const m = await one('SELECT closing_date, possession_date, revision FROM concierge_moves WHERE id=?', [id]);
  assert.equal(new Date(m.closing_date).toISOString().slice(0, 10), '2026-11-25');
  assert.equal(m.possession_date, null);
  assert.equal(Number(m.revision), 2);
  assert.equal((await one("SELECT text FROM concierge_move_log WHERE move_id=? AND kind='dates'", [id])).text, 'Closing: 2026-11-20 → 2026-11-25; Possession: 2026-11-21 → (none)');
  await assert.rejects(moves.setStage(w.referrer, { move_id: id, revision: 2, stage: 'before_closing' }), (e) => e.statusCode === 403);
  assert.equal((await moves.setStage(w.provider, { move_id: id, revision: 2, stage: 'before_closing' })).revision, 3);
  await assert.rejects(moves.setDates(w.referrer, { move_id: id, revision: 3, closing_date: '2026-13-01' }), /not a real date/);
  const e = await moves.escalate(w.referrer, { move_id: id, revision: 3, reason: 'No call back in two days' });
  assert.equal(e.revision, 4);
  await assert.rejects(moves.escalate(w.referrer, { move_id: id, revision: 4, clear: '1' }), (x) => x.statusCode === 403);
  await assert.rejects(moves.assign(w.provider, { move_id: id, revision: 4, assignee_user_id: 999999 }), /active member/);
  const agent = await member(w, 'coordinator@concierge.example');
  assert.equal((await moves.assign(w.provider, { move_id: id, revision: 4, assignee_user_id: agent })).assignee_user_id, agent);
  const c = await moves.cancelMove(w.referrer, { move_id: id, revision: 5, reason: 'Client chose another house' });
  assert.equal(c.status, 'cancelled');
  await assert.rejects(moves.setDates(w.referrer, { move_id: id, revision: 6, closing_date: '2026-11-26' }), /cancelled/);
  assert.deepEqual((await q('SELECT kind FROM concierge_move_log WHERE move_id=? ORDER BY id', [id])).map((l) => l.kind), ['created', 'dates', 'stage', 'escalation', 'cancel']);
});

test('Plan A is same-workspace only; the provider is another project; the address fits the job column', async () => {
  const w = await world();
  const other = await world({ email: 'other@concierge.example' });
  await assert.rejects(moves.referMove(w.referrer, baseMove(w, { to_project_id: other.repair })), (e) => e.statusCode === 404);
  await assert.rejects(moves.referMove(w.referrer, baseMove(w, { to_project_id: w.realty })), (e) => e.statusCode === 400);
  await assert.rejects(moves.referMove(w.referrer, baseMove(w, { address: 'x'.repeat(256) })), /Address is too long/);
  await assert.rejects(moves.referMove(w.referrer, baseMove(w, { state: 'Kentucky' })), /State/);
  await assert.rejects(moves.referMove(w.referrer, baseMove(w, { zip: '4047' })), /ZIP/);
  await assert.rejects(moves.referMove(other.referrer, baseMove(w)), /Client not found/, 'a client of another workspace');
  assert.equal(await count('SELECT COUNT(*) AS n FROM concierge_moves'), 0);
});

test('a workspace logo too big for the move column does not break Refer; a small one is copied', async () => {
  const w = await world();
  const big = `data:image/png;base64,${Buffer.alloc(100 * 1024, 7).toString('base64')}`;
  await saveBranding(w.workspaceId, { brand_color: '#0f6b5c', logo_data: big });
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const m = await one('SELECT cobrand_logo, cobrand_color FROM concierge_moves WHERE id=?', [id]);
  assert.equal(m.cobrand_logo, null, 'a 100 KB logo is not copied into a TEXT column');
  assert.equal(m.cobrand_color, '#0f6b5c');
  const small = `data:image/png;base64,${Buffer.alloc(2 * 1024, 7).toString('base64')}`;
  await saveBranding(w.workspaceId, { brand_color: '#0f6b5c', logo_data: small });
  const r = await moves.referMove(w.referrer, baseMove(w, { address: '102 Fixture Lane' }));
  assert.equal((await one('SELECT cobrand_logo FROM concierge_moves WHERE id=?', [r.id])).cobrand_logo, small);
});

test('provider writes need jobs.edit: a jobs.view-only login reads the move but cannot cancel, re-date, escalate, stage or assign it', async () => {
  const w = await world();
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const viewer = await member(w, 'viewonly@concierge.example', { permissions: ['jobs.view'] });
  const vs = { workspaceId: w.workspaceId, projectId: w.repair, userId: viewer };
  assert.equal((await moves.readMove(vs, id)).side, 'provider', 'jobs.view still reads the move');
  const denied = (e) => e.statusCode === 403;
  await assert.rejects(moves.cancelMove(vs, { move_id: id, revision: 1, reason: 'test' }), denied);
  await assert.rejects(moves.setDates(vs, { move_id: id, revision: 1, closing_date: '2026-11-25' }), denied);
  await assert.rejects(moves.escalate(vs, { move_id: id, revision: 1, reason: 'test' }), denied);
  await assert.rejects(moves.setStage(vs, { move_id: id, revision: 1, stage: 'before_closing' }), denied);
  await assert.rejects(moves.assign(vs, { move_id: id, revision: 1, assignee_user_id: viewer }), denied);
  const m = await one('SELECT status, revision, closing_date FROM concierge_moves WHERE id=?', [id]);
  assert.equal(m.status, 'open'); assert.equal(Number(m.revision), 1);
  const editor = await member(w, 'editor@concierge.example', { permissions: ['jobs.view', 'jobs.edit'] });
  const es = { workspaceId: w.workspaceId, projectId: w.repair, userId: editor };
  assert.equal((await moves.setDates(es, { move_id: id, revision: 1, closing_date: '2026-11-25' })).revision, 2);
  assert.equal((await moves.cancelMove(es, { move_id: id, revision: 2, reason: 'Client withdrew' })).status, 'cancelled');
});

test('live fix 2026-10-12: home new_requests carry only real values, never a false null for an unselected column', async () => {
  const w = await world();
  const requests = await import('../src/concierge/requests.js');
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const r = await requests.fileRequest(w.referrer, { move_id: id, kind: 'multi', title: 'Before closing', items: 'Patch hall drywall' });
  const home = await moves.homeData(w.provider);
  assert.equal(home.new_requests.length, 1);
  const row = home.new_requests[0];
  assert.equal(row.id, Number(r.id)); assert.equal(row.move_id, id); assert.equal(row.title, 'Before closing');
  for (const [k, v] of Object.entries(row)) assert.notEqual(v, null, `${k} is null`);
  for (const k of ['workspace_id', 'project_id', 'created_by', 'document_id']) assert.ok(!(k in row) || row[k] != null, `${k} must be real or absent`);
  const full = moves.reqRow(await one('SELECT * FROM concierge_requests WHERE id=?', [r.id]));
  assert.equal(full.workspace_id, w.workspaceId); assert.equal(full.created_by, w.userId); assert.equal(full.document_id, null, 'a full row still maps its nulls');
});
