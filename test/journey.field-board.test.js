import { grantTestApps } from './helpers.js';
// test/journey.field-board.test.js: the Field board card order, one status control, the next-step button and the CRM strip.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function owner() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'f@example.com', password: 'longenough123', name: 'F', workspace: 'Roof Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const p = await one('SELECT * FROM projects'); const u = await one('SELECT * FROM users');
  await grantTestApps(p.workspace_id, ['crm', 'field']);
  return { cookie, project: p, s: { workspaceId: p.workspace_id, projectId: p.id, userId: u.id } };
}

test('card: customer first, ID small; one status select with an Update status submit; Next button; no Move button', async () => {
  const { cookie, project, s } = await owner();
  const job = await field.createJobTx(s, { customer_name: 'Tom Quillfeather', address: '12 Main St', price: '1250' });
  const res = await app.inject({ method: 'GET', url: `/field/board?project=${project.id}`, headers: { cookie } });
  assert.equal(res.statusCode, 200);
  const card = res.body.match(new RegExp(`<article class="panel field-card"[^>]*data-job="${job.id}"[\\s\\S]*?</article>`))[0];
  // Marcos 10/07: the Job ID is the card title, the customer sits under it.
  assert.ok(card.indexOf(job.job_code) < card.indexOf('Tom Quillfeather'), 'Job ID before the customer');
  assert.match(card, new RegExp(`<strong class="mono">${job.job_code}</strong>`));
  assert.ok(job.structured_job_code, 'created job has a separate project reference');
  assert.match(card, new RegExp(`<small class="muted mono field-card-reference">Ref\\. ${job.structured_job_code}</small>`));
  assert.match(card, /class="field-card-id"[^>]*>Tom Quillfeather</);
  assert.match(card, /<select name="status" aria-label="Status">/);
  assert.match(card, /<button class="btn-ghost" type="submit">Update status<\/button>/);
  assert.doesNotMatch(card, />Move<\/button>/);
  assert.match(card, /name="status" value="Bid Submitted">Next step: Bid Submitted</);
});

test('CRM strip: N leads waiting, M bids out, linking to the CRM board', async () => {
  const { cookie, project, s } = await owner();
  const board = await crm.readPipeline(s, {});
  const c = await crm.createContactTx(s, { name: 'Lead' });
  for (const k of ['new_lead', 'contacted', 'bid_sent']) await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: board.stages.find(x => x.journey_step === k).id, title: k });
  const res = await app.inject({ method: 'GET', url: `/field/board?project=${project.id}`, headers: { cookie } });
  assert.match(res.body, /class="field-crm-strip"[\s\S]*?From the CRM: <a href="\/crm\/opportunities\?project=\d+">2 leads waiting, 1 bid out<\/a>/);
});

test('a job with no customer shows "no customer" with a fix link', async () => {
  const { cookie, project, s } = await owner();
  const job = await field.createJobTx(s, { customer_name: 'Will Vanish' });
  await q('UPDATE field_jobs SET contact_id=NULL WHERE id=?', [job.id]);
  const res = await app.inject({ method: 'GET', url: `/field/board?project=${project.id}`, headers: { cookie } });
  assert.match(res.body, new RegExp(`href="/field/job\\?project=\\d+&job=${job.id}&tab=overview"[^>]*>no customer`));
});
