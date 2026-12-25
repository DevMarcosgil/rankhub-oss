// Regression (Dec 22, 2026): "Approvals don't work for me" — the owner hit
// {"error":"not_found"} from BOTH home shells. The Classic home "Waiting on
// you" card (src/ui/classic-home.js buildClassicHomeModel) hardcoded the
// waiting href to the bare '/harness/approvals', and the ROS home card
// (src/ros/home-center.js buildHomeCenterModel) did the same. That route's
// ownerPageScope refuses any request without a valid ?project= and answers
// 404 {"error":"not_found"}, so every "Decide" button and the "Approvals"
// header link on the home cards dead-ended on raw JSON. (The Dec 21 fix on
// claude/ros-approvals-card-fix-2026-12-21 repaired only the ROS model href
// and was never merged; the Classic model was untouched by it.)
//
// This suite derives the URL from each shell's home model itself and proves
// the target resolves for the owner (200 HTML carrying the pending queue),
// pins the old failure mode (bare /harness/approvals still 404s), and proves
// the decide endpoint the Classic queue page posts to actually decides an
// item (reject path — no tool execution) end to end.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_approvals_links
// (repo AGENTS.md rule 12: one file, own database).
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_POLICY = '1';
process.env.CLASSIC_HOME_CENTER = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-approvals-links';
const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { queueApproval } = await import('../src/harness/policy.js');
const { buildHomeCenterModel } = await import('../src/ros/home-center.js');
const { buildClassicHomeModel } = await import('../src/ui/classic-home.js');

let app, owner, projectId, approvalId;
const cookieFor = (uid, wid) => 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  if (!ok) return;
  await resetTables();
  owner = await createWorkspaceWithOwner({ email: 'approvals-links-owner@example.com', password: 'owner-secret-123', workspaceName: 'Approvals Links Co', plan: 'agency' });
  await setWorkspaceApps(owner.workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'Approvals Links Project', 'approvalslinks.example.com']);
  projectId = Number(p.insertId);
  const queued = await queueApproval(owner.workspaceId, {
    projectId, tool: 'books/journal-new', action: 'post-entry',
    payload: { kind: 'tool', toolkit: 'books', slug: 'journal-new', args: { project: projectId, run: true, action: 'post-entry', params: {} } },
    requester: { api_key_id: null, user_id: owner.userId }, tier: 3,
    reason: 'financial record write', facts: ['fixture approval for the home card links'],
  });
  approvalId = queued.id;
});

const ownerBrowser = () => createBrowser(app, { cookie: cookieFor(owner.userId, owner.workspaceId) });
const homeCenter = () => buildHomeCenterModel({
  project: { id: projectId, name: 'Approvals Links Project' },
  approvals: { count: 1, top: { id: approvalId, title: 'financial record write' }, items: [{ id: approvalId, title: 'financial record write', expiresAt: null }] },
});

test('the ROS home waiting card target serves the owner the approvals queue (200 HTML, pending item listed)', skip, async () => {
  const model = homeCenter();
  const res = await ownerBrowser().get(model.waiting.href);
  assert.equal(res.statusCode, 200, `${model.waiting.href} -> ${res.statusCode}: ${res.body.slice(0, 300)}`);
  assert.match(res.headers['content-type'] || '', /text\/html/);
  assert.match(res.body, new RegExp(`#${approvalId}\\b`));
});

test('the Classic home waiting card target serves the owner the Classic queue (200 HTML, pending item listed)', skip, async () => {
  const model = buildClassicHomeModel({ homeCenter: homeCenter(), project: { id: projectId }, actions: [] });
  assert.ok(model.waiting, 'waiting panel present');
  const res = await ownerBrowser().get(model.waiting.href);
  assert.equal(res.statusCode, 200, `${model.waiting.href} -> ${res.statusCode}: ${res.body.slice(0, 300)}`);
  assert.match(res.headers['content-type'] || '', /text\/html/);
  assert.match(res.body, /AI approval queue/);
  assert.match(res.body, new RegExp(`#${approvalId}\\b`));
});

test('the old card target (bare /harness/approvals, no project) is exactly the JSON 404 the owner hit', skip, async () => {
  const res = await ownerBrowser().get('/harness/approvals');
  assert.equal(res.statusCode, 404, res.body.slice(0, 200));
  assert.deepEqual(JSON.parse(res.body), { error: 'not_found' });
});

test('the decide endpoint the Classic queue page posts to decides the item (reject)', skip, async () => {
  const browser = ownerBrowser();
  const queue = await browser.get(`/harness/approvals?project=${projectId}`);
  assert.equal(queue.statusCode, 200, queue.body.slice(0, 200));
  const form = queue.body.match(new RegExp(`action="([^"]*decide[^"]*)"[\\s\\S]{0,600}?name="review_hash" value="([^"]+)"`));
  assert.ok(form, 'queue page carries a decide form with a review hash');
  const decidePath = form[1].replace(/&amp;/g, '&');
  const res = await browser.request({
    method: 'POST', url: decidePath,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ approval_id: String(approvalId), review_hash: form[2], decision: 'reject' }).toString(),
  });
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  assert.match(res.body, new RegExp(`Approval #${approvalId}: rejected`));
  const row = await one('SELECT status FROM harness_approvals WHERE id = ?', [approvalId]);
  assert.equal(row.status, 'rejected');
});
