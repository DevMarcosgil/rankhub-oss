import { grantTestApps } from './helpers.js';
// test/journey.today.test.js: the CRM Today home: four lists, Add lead, Follow up, review link, nothing it cannot do.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');
const rep = await import('../src/crm/reputation.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function owner() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 't@example.com', password: 'longenough123', name: 'T', workspace: 'Roof Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const p = await one('SELECT * FROM projects'); const u = await one('SELECT * FROM users');
  await grantTestApps(p.workspace_id, ['crm', 'field']);
  return { cookie, project: p, s: { workspaceId: p.workspace_id, projectId: p.id, userId: u.id } };
}
const section = (body, h) => (body.match(new RegExp(`<section class="today-list"[^>]*>\\s*<h2>${h}[\\s\\S]*?</section>`)) || [''])[0];
const at = (board, k) => board.stages.find(x => x.journey_step === k).id;

test('Simple /crm is Today: four headed lists with counts, oldest lead first, ≤10 rows with Show all; Advanced keeps the old redirect', async () => {
  const { cookie, project, s } = await owner();
  const board = await crm.readPipeline(s, {});
  for (let i = 0; i < 12; i++) {
    const c = await crm.createContactTx(s, { name: `Lead ${String(i).padStart(2, '0')}`, phone: '859-555-01' + String(i).padStart(2, '0') });
    await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: at(board, 'new_lead'), title: 'Roof leak' });
  }
  await q('UPDATE crm_opportunities o JOIN crm_contacts c ON c.id=o.contact_id SET o.stage_changed_at = NOW(3) - INTERVAL (20 - CAST(SUBSTRING(c.name, 6) AS UNSIGNED)) DAY');
  const res = await app.inject({ method: 'GET', url: `/crm?project=${project.id}`, headers: { cookie } });
  assert.equal(res.statusCode, 200);
  const leads = section(res.body, 'Leads waiting');
  assert.match(leads, /<h2>Leads waiting <span class="count-pill">12<\/span><\/h2>/);
  assert.equal((leads.match(/class="today-row"/g) || []).length, 10);
  assert.ok(leads.indexOf('Lead 00') < leads.indexOf('Lead 01'), 'oldest first');
  assert.match(leads, /20 days waiting/); assert.match(leads, /href="tel:8595550100"/);
  assert.match(leads, /value="contacted"[^>]*>Mark contacted</);
  assert.match(leads, /href="\/crm\?project=\d+&amp;show=leads"[^>]*>Show all/);
  for (const h of ['Bids with no answer', 'Visits today', 'Reviews to ask']) assert.match(res.body, new RegExp(`<h2>${h} <span class="count-pill">0</span>`));
  const all = await app.inject({ method: 'GET', url: `/crm?project=${project.id}&show=leads`, headers: { cookie } });
  assert.equal((section(all.body, 'Leads waiting').match(/class="today-row"/g) || []).length, 12);
  await q("UPDATE users SET ui_mode='advanced'");
  const adv = await app.inject({ method: 'GET', url: `/crm?project=${project.id}`, headers: { cookie } });
  assert.equal(adv.statusCode, 302);
});

test('Bids with no answer: only bid_sent older than 3 days; Follow up logs a note and a task due today', async () => {
  const { cookie, project, s } = await owner();
  const board = await crm.readPipeline(s, {});
  const c = await crm.createContactTx(s, { name: 'Bid Person' });
  const old = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: at(board, 'bid_sent'), title: 'Reroof', amount_cents: 1450000 });
  await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: at(board, 'bid_sent'), title: 'Fresh bid' });
  await q('UPDATE crm_opportunities SET stage_changed_at = NOW(3) - INTERVAL 5 DAY WHERE id=?', [old.id]);
  const res = await app.inject({ method: 'GET', url: `/crm?project=${project.id}`, headers: { cookie } });
  const bids = section(res.body, 'Bids with no answer');
  assert.match(bids, /count-pill">1</); assert.match(bids, /\$14,500\.00/); assert.match(bids, /5 days/);
  assert.doesNotMatch(bids, /Fresh bid/);
  const b = createBrowser(app, { cookie });
  const r = await b.request({ method: 'POST', url: '/crm/today/follow-up', payload: { project: String(project.id), opportunity_id: String(old.id) } });
  assert.equal(r.statusCode, 302);
  const t = await one('SELECT * FROM crm_tasks');
  assert.match(t.title, /Follow up: Reroof/);
  assert.equal(new Date(t.due_at).toISOString().slice(0, 10), field.businessDay().date);
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='opportunity.followup' AND entity_id=?", [old.id]));
});

test('Visits today: today\'s appointments and jobs starting today, with a maps link', async () => {
  const { cookie, project, s } = await owner();
  const job = await field.createJobTx(s, { customer_name: 'Build Today', address: '12 Main St, Richmond KY', status: 'Scheduled', date_build_start: field.businessDay().date });
  await field.createJobTx(s, { customer_name: 'Build Later', status: 'Scheduled', date_build_start: '2099-01-01' });
  const res = await app.inject({ method: 'GET', url: `/crm?project=${project.id}`, headers: { cookie } });
  const v = section(res.body, 'Visits today');
  assert.match(v, /count-pill">1</); assert.match(v, new RegExp(job.job_code));
  assert.match(v, /href="https:\/\/www\.google\.com\/maps\/search\/\?api=1&amp;query=12%20Main%20St%2C%20Richmond%20KY"/);
  assert.doesNotMatch(v, /Build Later/);
});

test('Reviews to ask: Paid in 14 days with no request; Send review link records a copied request, sends nothing, moves the step', async () => {
  const { cookie, project, s } = await owner();
  await rep.saveSettings(s, { review_url: 'https://g.page/r/example/review' });
  const job = await field.createJobTx(s, { customer_name: 'Paid Person', status: 'Paid' });
  const res = await app.inject({ method: 'GET', url: `/crm?project=${project.id}`, headers: { cookie } });
  assert.match(section(res.body, 'Reviews to ask'), /count-pill">1</);
  const b = createBrowser(app, { cookie });
  const r = await b.request({ method: 'POST', url: '/crm/today/review-link', payload: { project: String(project.id), job_id: String(job.id) } });
  assert.equal(r.statusCode, 302); assert.match(r.headers.location, /copied=\d+/);
  const req = await one('SELECT * FROM crm_review_requests');
  assert.equal(req.status, 'copied'); assert.equal(req.channel, 'link'); assert.equal(req.source, 'journey');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_review_request_due'")).n), 0, 'nothing queued to draft or send');
  const after = await app.inject({ method: 'GET', url: r.headers.location, headers: { cookie } });
  assert.match(after.body, /value="https:\/\/g\.page\/r\/example\/review" readonly/);
  assert.match(section(after.body, 'Reviews to ask'), /count-pill">0</);
  assert.equal((await one('SELECT s.journey_step FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id WHERE o.id=?', [job.opportunity_id])).journey_step, 'review_asked');
});

test('Add lead creates exactly two rows (contact + deal at New lead); nothing else', async () => {
  const { cookie, project } = await owner();
  await q('INSERT INTO simple_profiles (project_id, services, towns, rivals) VALUES (?, ?, ?, ?)', [project.id, '["roof repair","gutters"]', '["Richmond"]', '[]']);
  const page = await app.inject({ method: 'GET', url: `/crm?project=${project.id}`, headers: { cookie } });
  assert.match(page.body, /<option>roof repair<\/option><option>gutters<\/option>/);
  const b = createBrowser(app, { cookie });
  const r = await b.request({ method: 'POST', url: '/crm/today/lead', payload: { project: String(project.id), name: 'New Person', phone: '859-555-0199', address: '5 Oak Ln', service: 'gutters', source: 'Yard sign' } });
  assert.equal(r.statusCode, 302);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts')).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_opportunities')).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_tasks')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs')).n), 0);
  const c = await one('SELECT * FROM crm_contacts'); assert.equal(c.address_line1, '5 Oak Ln'); assert.equal(c.source, 'Yard sign');
  const d = await one('SELECT o.title, s.journey_step FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id');
  assert.deepEqual([d.title, d.journey_step], ['gutters', 'new_lead']);
  const bad = await b.request({ method: 'POST', url: '/crm/today/lead', payload: { project: String(project.id), name: '' } });
  assert.equal(bad.statusCode, 400);
});

test('with sending off, Today links to no Messages, Campaigns or Workflows; Call is a tel: link only', async () => {
  const { cookie, project, s } = await owner();
  const board = await crm.readPipeline(s, {});
  const c = await crm.createContactTx(s, { name: 'Caller', phone: '859-555-0123' });
  await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: at(board, 'new_lead'), title: 'x' });
  const res = await app.inject({ method: 'GET', url: `/crm?project=${project.id}`, headers: { cookie } });
  const main = (res.body.match(/<div class="crm-today"[\s\S]*<\/div>\s*<!-- \/crm-today -->/) || [''])[0];
  assert.ok(main.length > 0);
  for (const href of ['/crm/conversations', '/crm/campaigns', '/crm/workflows']) assert.doesNotMatch(main, new RegExp(`href="${href}`));
  assert.doesNotMatch(main, />Text</);
  assert.match(main, /href="tel:8595550123"[^>]*>Call</);
});

test('assigned-only sees only their jobs on Today', async () => {
  const { s } = await owner();
  const { loadToday } = await import('../src/simple/crm-today.js');
  await field.createJobTx(s, { customer_name: 'Not Theirs', status: 'Scheduled', date_build_start: field.businessDay().date });
  const team = await import('../src/field/team.js');
  await team.seedDefaultRoles(s);
  const { hashPassword } = await import('../src/auth.js');
  const userId = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [s.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Crew', 'member'])).insertId;
  const crew = await one("SELECT id FROM field_roles WHERE workspace_id=? AND name='Crew'", [s.workspaceId]);
  await team.setUserRole(s, { user_id: userId, role_id: crew.id });
  // A quiet bid on an unassigned job must not show either (its deal is hidden by dealVisibilitySql).
  const bidJob = await field.createJobTx(s, { customer_name: 'Bid Not Theirs', status: 'Bid Submitted' });
  await q('UPDATE crm_opportunities SET stage_changed_at = NOW(3) - INTERVAL 9 DAY WHERE id=?', [bidJob.opportunity_id]);
  assert.equal((await loadToday(s, {})).bids.count, 1, 'the owner sees the quiet bid');
  const t = await loadToday({ ...s, userId }, {});
  assert.equal(t.visits.count, 0); assert.equal(t.bids.count, 0); assert.equal(t.hideMoney, true);
});
