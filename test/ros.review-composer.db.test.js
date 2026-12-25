import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createJobTx } = await import('../src/field/store.js');
const { saveSettings } = await import('../src/crm/reputation.js');
const { setConsent } = await import('../src/crm/messaging.js');
const { buildApp } = await import('../src/app.js');
const { buildReviewRequestMessage } = await import('../src/ros/ros-review-request-engine.js');
let app;
before(async () => { await resetTables(); app = await buildApp({ logger:false }); });
after(async () => { await app?.close(); await closePool(); });

test('review drafts ask for honest feedback and reject unsafe links', () => {
  const message = buildReviewRequestMessage({ companyName:'Maple', customerName:'Jan May', work:'Roof repair near chimney', reviewUrl:'https://g.page/r/demo/review' });
  assert.match(message.sms_text, /Hi Jan/);
  assert.match(message.sms_text, /a repair near chimney/);
  assert.doesNotMatch(message.sms_text, /if we|roof repair|five.star/i);
  assert.match(message.sms_text, /Reply STOP/);
  assert.doesNotMatch(message.email_body, /Reply STOP/);
  for (const reviewUrl of ['javascript:alert(1)', 'https://user:pass@example.com', 'https://example.com\nmalicious']) {
    assert.equal(buildReviewRequestMessage({ reviewUrl }).ready, false);
  }
});

test('job review uses the project link and current consent without opening a device texting bypass', async () => {
  const owner = await createWorkspaceWithOwner({ email:'feedback@example.com', password:'long-test-passphrase', workspaceName:'Reviews', plan:'pro' });
  const { workspaceId, userId } = owner;
  const make = async name => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, name, name + '.example.com'])).insertId;
  const projectId = await make('Maple'), other = await make('Birch');
  const scope = { workspaceId, userId, projectId, role:'owner' };
  const job = await createJobTx(scope, { customer_name:'Ann Example', customer_phone:'+15025550117', description:'Gutter cleaning', status:'Paid' });
  const browser = createBrowser(app, { cookie:'rh_session=' + signSession({ uid:userId, wid:workspaceId, sv:0, exp:Date.now()+3600000 }) });
  const page = () => browser.get('/ros/jobs/' + job.id + '/review?project=' + projectId + '&review_url=https://wrong.example.com');
  await saveSettings({ ...scope, projectId:other }, { review_url:'https://g.page/r/birch/review' });
  const missing = await page();
  assert.equal(missing.statusCode, 200);
  assert.match(missing.body, /Reputation settings/);
  assert.doesNotMatch(missing.body, /wrong\.example\.com|birch\/review/);
  await saveSettings(scope, { review_url:'https://g.page/r/maple/review' });
  const draft = await page();
  assert.match(draft.body, /maple\/review/);
  assert.match(draft.body, /No recorded consent/);
  assert.doesNotMatch(draft.body, /Reply STOP|href="sms:/);
  const consent = { contact_id:job.contact_id, channel:'sms', source:'test fixture' };
  await setConsent(scope, { ...consent, status:'granted' });
  const approved = await page();
  assert.match(approved.body, /Hi Ann/);
  assert.match(approved.body, /Gutter cleaning/);
  assert.match(approved.body, /Reply STOP/);
  assert.doesNotMatch(approved.body, /href="sms:/);
  await setConsent(scope, { ...consent, status:'revoked' });
  const blocked = await browser.get('/ros/jobs/' + job.id + '/review?project=' + projectId + '&format=json');
  assert.equal(blocked.json().review.sms_text, '');
  assert.equal((await one('SELECT COUNT(*) n FROM crm_messages WHERE workspace_id=? AND project_id=?', [workspaceId, projectId])).n, 0);
});
