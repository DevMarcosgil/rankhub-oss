import { grantTestApps } from './helpers.js';
// test/journey.crm-board.test.js: the CRM board opens on the journey; next-step buttons; Lost asks why.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const crm = await import('../src/crm/store.js');
const { stepDeal } = await import('../src/journey-actions.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function owner() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'o@example.com', password: 'longenough123', name: 'O', workspace: 'Roof Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const p = await one('SELECT * FROM projects'); const u = await one('SELECT * FROM users');
  await grantTestApps(p.workspace_id, ['crm', 'field']);
  return { cookie, project: p, s: { workspaceId: p.workspace_id, projectId: p.id, userId: u.id } };
}

test('board opens on Customer journey showing new_lead … lost; the toggle adds the job side; card shows name, phone, days, buttons', async () => {
  const { cookie, project, s } = await owner();
  const board = await crm.readPipeline(s, {});
  const c = await crm.createContactTx(s, { name: 'Dana Ross', phone: '859-555-0101' });
  await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: board.stages[0].id, title: 'Roof leak', amount_cents: 50000 });
  await q('UPDATE crm_opportunities SET stage_changed_at = NOW(3) - INTERVAL 4 DAY');
  const res = await app.inject({ method: 'GET', url: `/crm/opportunities?project=${project.id}`, headers: { cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /<option value="\d+" selected>Customer journey<\/option>/);
  assert.match(res.body, /aria-label="New lead"/); assert.match(res.body, /aria-label="Lost"/);
  assert.doesNotMatch(res.body, /aria-label="In progress"/, 'job side hidden by default');
  assert.match(res.body, /Show the job side/);
  assert.match(res.body, /href="tel:8595550101"/); assert.match(res.body, /4 days in New lead/);
  assert.match(res.body, /value="contacted"[^>]*>Mark contacted</);
  const all = await app.inject({ method: 'GET', url: `/crm/opportunities?project=${project.id}&side=all`, headers: { cookie } });
  assert.match(all.body, /aria-label="In progress"/); assert.match(all.body, /Hide the job side/);
});

test('the step action moves the deal; Lost without a reason is refused; with a typed reason it is lost and logged', async () => {
  const { s } = await owner();
  const board = await crm.readPipeline(s, {});
  const st = (k) => board.stages.find(x => x.journey_step === k);
  const c = await crm.createContactTx(s, { name: 'Lee' });
  const d = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: st('bid_sent').id, title: 'Gutters' });
  await assert.rejects(stepDeal(s, { opportunity_id: d.id, expected_stage_id: st('bid_sent').id, step: 'lost' }), /Say why/);
  await stepDeal(s, { opportunity_id: d.id, expected_stage_id: st('bid_sent').id, step: 'lost', lost_reason: 'Went with a cousin' });
  const row = await one('SELECT * FROM crm_opportunities WHERE id=?', [d.id]);
  assert.equal(row.stage_id, st('lost').id); assert.equal(row.status, 'lost');
  assert.match((await one("SELECT detail FROM crm_activity WHERE action='opportunity.lost' ORDER BY id DESC LIMIT 1")).detail, /Went with a cousin/);
  await assert.rejects(stepDeal(s, { opportunity_id: d.id, expected_stage_id: st('bid_sent').id, step: 'won' }), /Stage changed/, 'two-device check');
  await assert.rejects(stepDeal(s, { opportunity_id: d.id, expected_stage_id: st('lost').id, step: 'nope' }), /not a step/);
});

test('a WSG pipeline still opens behind "Everything else" with its plain controls', async () => {
  const { cookie, project, s } = await owner();
  await crm.ensurePipeline(s);
  const p = await q("INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,'WSG Leads')", [s.workspaceId, s.projectId]);
  await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,'Hot',0,'open')", [s.workspaceId, p.insertId]);
  const res = await app.inject({ method: 'GET', url: `/crm/opportunities?project=${project.id}&pipeline_id=${p.insertId}`, headers: { cookie } });
  assert.match(res.body, /<optgroup label="Everything else">/);
  assert.doesNotMatch(res.body, /Show the job side/);
});

test('no money.view: no amount anywhere on the board (ruling 15), HTML and JSON', async () => {
  const { project, s } = await owner();
  const field = await import('../src/field/store.js');
  const team = await import('../src/field/team.js');
  const { hashPassword, signSession } = await import('../src/auth.js');
  await field.createJobTx(s, { customer_name: 'Price Hidden', price: '12345' }); // the job's deal carries $12,345.00
  const crewId = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [s.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Crew', 'member'])).insertId;
  await team.seedDefaultRoles(s);
  const crew = await one("SELECT id FROM field_roles WHERE workspace_id=? AND name='Crew'", [s.workspaceId]);
  await team.setUserRole(s, { user_id: crewId, role_id: crew.id });
  // A Crew login is assigned-only; assign the job so its deal is visible and the mask (not the visibility rule) is what hides the amount.
  const job = await one('SELECT id FROM field_jobs');
  await team.assign(s, { job_id: job.id, user_id: crewId }); // as test/r13-field.plans.test.js:141
  const cookie = `rh_session=${signSession({ uid: crewId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
  const html = await app.inject({ method: 'GET', url: `/crm/opportunities?project=${project.id}&side=all`, headers: { cookie } });
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Price Hidden/, 'the deal is on the board');
  assert.doesNotMatch(html.body, /12,345/, 'no amount, total or KPI value');
  const list = await app.inject({ method: 'GET', url: `/crm/opportunities?project=${project.id}&view=list`, headers: { cookie } });
  assert.doesNotMatch(list.body, /12,345/);
  const json = await app.inject({ method: 'GET', url: `/crm/opportunities?project=${project.id}&format=json`, headers: { cookie } });
  assert.doesNotMatch(json.body, /1234500|12,345/);
  const fc = await app.inject({ method: 'GET', url: `/crm/opportunities?project=${project.id}&tab=forecast`, headers: { cookie } });
  assert.doesNotMatch(fc.body, /12,345/);
});

// Ruling 21 (Marcos 2026-10-06): Dashboard, Attribution and the Conversations deal list mask money like the board.
test('no money.view: CRM Dashboard, Attribution and the Conversations deal list show no money; the owner still does', async () => {
  const { cookie: ownerCookie, project, s } = await owner();
  const field = await import('../src/field/store.js');
  const team = await import('../src/field/team.js');
  const msg = await import('../src/crm/messaging.js');
  const { hashPassword, signSession } = await import('../src/auth.js');
  const open = await field.createJobTx(s, { customer_name: 'Open Money', price: '12345' });
  await field.createJobTx(s, { customer_name: 'Won Money', price: '54321', status: 'Sold' });
  // Reporting counts won by the deal's own status (src/crm/reporting.js), which a stage move does not set.
  await q("UPDATE crm_opportunities SET status='won' WHERE title LIKE '%Won Money'");
  const crewId = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [s.workspaceId, 'crew2@example.com', hashPassword('longenough123'), 'Crew', 'member'])).insertId;
  await team.seedDefaultRoles(s);
  const crew = await one("SELECT id FROM field_roles WHERE workspace_id=? AND name='Crew'", [s.workspaceId]);
  await team.setUserRole(s, { user_id: crewId, role_id: crew.id });
  const conv = await msg.openConversation(s, { contact_id: open.contact_id, channel: 'email' });
  const crewCookie = `rh_session=${signSession({ uid: crewId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
  const pages = [`/crm/dashboard?project=${project.id}`, `/crm/dashboard?project=${project.id}&format=json`, `/crm/attribution?project=${project.id}`, `/crm/attribution?project=${project.id}&format=json`, `/crm/conversations?project=${project.id}&c=${conv.id}&format=json`];
  const money = /12,345|1234500|54,321|5432100/;
  for (const url of pages) {
    const mine = await app.inject({ method: 'GET', url, headers: { cookie: ownerCookie } });
    assert.equal(mine.statusCode, 200, url); assert.match(mine.body, money, `owner sees money on ${url} (the fixture bites)`);
    const theirs = await app.inject({ method: 'GET', url, headers: { cookie: crewCookie } });
    assert.equal(theirs.statusCode, 200, url); assert.doesNotMatch(theirs.body, money, `no money for the crew on ${url}`);
  }
});

test('a Lost deal stepped back to an open step is open again (it returns to Today); its lost reason is cleared', async () => {
  const { s } = await owner();
  const board = await crm.readPipeline(s, {});
  const st = (k) => board.stages.find(x => x.journey_step === k);
  const c = await crm.createContactTx(s, { name: 'Rae' });
  const d = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: st('bid_sent').id, title: 'Siding' });
  await stepDeal(s, { opportunity_id: d.id, expected_stage_id: st('bid_sent').id, step: 'lost', lost_reason: 'Price' });
  assert.equal((await one('SELECT status FROM crm_opportunities WHERE id=?', [d.id])).status, 'lost');
  await stepDeal(s, { opportunity_id: d.id, expected_stage_id: st('lost').id, step: 'contacted' });
  const row = await one('SELECT status, lost_reason_id, stage_id FROM crm_opportunities WHERE id=?', [d.id]);
  assert.equal(row.stage_id, st('contacted').id); assert.equal(row.status, 'open'); assert.equal(row.lost_reason_id, null);
});

test('live fix 2026-10-12: with the job side hidden, its deals stay in the column totals (Won, or Lost by status)', async () => {
  const { cookie, project, s } = await owner();
  const board = await crm.readPipeline(s, {});
  const st = (k) => board.stages.find(x => x.journey_step === k);
  const c = await crm.createContactTx(s, { name: 'Pat Paid' });
  await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: st('new_lead').id, title: 'Open one', amount_cents: 1000 });
  const paid = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: st('new_lead').id, title: 'Paid job', amount_cents: 100000 });
  const asked = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: st('new_lead').id, title: 'Review asked job', amount_cents: 200000 });
  const dropped = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: st('new_lead').id, title: 'Cancelled mid-job', amount_cents: 5000 });
  await q("UPDATE crm_opportunities SET stage_id=?, status='won' WHERE id=?", [st('paid').id, paid.id]);
  await q("UPDATE crm_opportunities SET stage_id=?, status='won' WHERE id=?", [st('review_asked').id, asked.id]);
  await q("UPDATE crm_opportunities SET stage_id=?, status='lost' WHERE id=?", [st('in_progress').id, dropped.id]);
  const res = await app.inject({ method: 'GET', url: `/crm/opportunities?project=${project.id}&format=json`, headers: { cookie } });
  assert.equal(res.statusCode, 200, res.body);
  const x = res.json().extra;
  assert.equal(x.total, 4);
  const sum = Object.values(x.stageTotals).reduce((a, t) => a + t.count, 0);
  assert.equal(sum, x.total, 'the visible columns add up to the deal count');
  assert.deepEqual([x.stageTotals[st('won').id].count, x.stageTotals[st('won').id].cents], [2, 300000], 'Paid and Review asked deals sit in Won');
  assert.equal(x.stageTotals[st('lost').id].count, 1, 'a lost deal on the job side sits in Lost');
  assert.equal(x.stageTotals[st('new_lead').id].count, 1);
  assert.equal(x.cards[paid.id].step_label, 'Paid', 'the card still names its real step');
  const html = await app.inject({ method: 'GET', url: `/crm/opportunities?project=${project.id}`, headers: { cookie } });
  const wonCol = html.body.split('aria-label="Won"')[1].split('kanban-col"')[0];
  assert.match(wonCol, /Paid job/); assert.match(wonCol, /Review asked job/); assert.match(wonCol, /in Paid/);
  const all = (await app.inject({ method: 'GET', url: `/crm/opportunities?project=${project.id}&format=json&side=all`, headers: { cookie } })).json().extra;
  assert.equal(all.stageTotals[st('paid').id].count, 1, 'with the job side shown, each deal is in its own column');
  assert.equal(all.stageTotals[st('won').id].count, 0);
});
