// test/journey.reviews.test.js: review_asked / review_received are derived and move the deal.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const rep = await import('../src/crm/reputation.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);
const stepOf = async (jobId) => (await one('SELECT s.journey_step FROM field_jobs j JOIN crm_opportunities o ON o.id=j.opportunity_id JOIN crm_stages s ON s.id=o.stage_id WHERE j.id=?', [jobId])).journey_step;

test('Paid → review planned → review_asked → linked review → review_received; an unlinked review changes nothing', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'r@example.com', password: 'longenough123', workspaceName: 'WS' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CRR', 'acmeroofing.example']);
  const s = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(s, { customer_name: 'Happy Customer', status: 'Paid' });
  assert.equal(await stepOf(job.id), 'paid');
  await rep.saveSettings(s, { review_url: 'https://g.page/r/example/review' });
  await rep.planRequests(s, { contact_ids: String(job.contact_id) });
  assert.equal(await stepOf(job.id), 'review_asked');
  await rep.addReview(s, { author: 'Someone Else', rating: 5, body: 'Great' });
  assert.equal(await stepOf(job.id), 'review_asked', 'a review with no customer link is not theirs');
  await rep.addReview(s, { author: 'Happy C.', rating: 5, body: 'Fixed the leak', contact_id: String(job.contact_id) });
  assert.equal(await stepOf(job.id), 'review_received');
  assert.equal(Number((await one('SELECT contact_id FROM crm_reviews WHERE author=?', ['Happy C.'])).contact_id), Number(job.contact_id));
  await assert.rejects(rep.addReview(s, { author: 'X', rating: 4, body: 'y', contact_id: '999999' }), /Contact not found/);
});
