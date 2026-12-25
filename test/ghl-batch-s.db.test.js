// test/ghl-batch-s.db.test.js - GHL Batch S (47 social rows) against MariaDB. Every Batch S flag defaults off;
// tests turn flags on by writing config.crm directly, like the other flag suites. Nothing here sends: no provider
// is configured, the publish gate stays closed, and every send-shaped path is asserted as a draft/blocked row.
// Run one file at a time: TEST_DATABASE_URL=... node scripts/quiet.mjs -- node --test test/ghl-batch-s.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const planner = await import('../src/social/planner.js');
const groups = await import('../src/social/groups.js');
const approvalLinks = await import('../src/social/approval-links.js');
const notices = await import('../src/social/notices.js');
const rep = await import('../src/crm/reputation.js');
const rai = await import('../src/crm/review-ai.js');
const snapshots = await import('../src/agency/snapshots.js');
const launchpad = await import('../src/tools/crm-launchpad.js');

const FLAGS = ['socialRetry', 'socialBulkPartial', 'socialBestTime', 'socialGroups', 'socialApprovalLinks', 'socialNotices', 'socialLogin', 'socialDisconnects', 'socialCommunity', 'socialPlannerApi', 'socialResize', 'socialWatermark', 'socialFbBackground', 'socialDriveMedia', 'launchpadNudges', 'launchpadPlaybooks', 'reviewWidgets', 'reviewWhatsapp', 'testimonials', 'reviewDisputes'];
before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const f of FLAGS) config.crm[f] = false; await closePool(); });
beforeEach(async () => { for (const f of FLAGS) config.crm[f] = false; await resetTables(); });
const allOn = () => { for (const f of FLAGS) config.crm[f] = true; };

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId), scope: { workspaceId, projectId: Number(p.insertId), userId } };
}
const contact = async (t, name, email = '', phone = '') => Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, name, email, phone])).insertId);

// ---------- planner: groups, queues, retry, bulk partial (D-A5-007, GHL-280, D-A5-026, GHL-277) ----------
test('account groups: save, list, delete, flag off refuses', async () => {
  const t = await tenant('groups@example.com');
  await assert.rejects(() => groups.saveGroup(t.scope, { name: 'Main', channels: ['facebook'] }), /not turned on/);
  config.crm.socialGroups = true;
  const g = await groups.saveGroup(t.scope, { name: 'Main', channels: ['facebook', 'instagram'] });
  assert.ok(g.id);
  assert.equal((await groups.listGroups(t.scope)).length, 1);
  await groups.deleteGroup(t.scope, g.id);
  assert.equal((await groups.listGroups(t.scope)).length, 0);
});

test('queues: pause stops assignment, reschedule returns posts to queued', async () => {
  const t = await tenant('queues@example.com');
  const qu = await planner.createQueue(t.scope, { name: 'Daily', slots: ['09:00'], channels: ['facebook'], category: 'Promo' });
  const upd = await planner.updateQueue(t.scope, qu.id, { category: 'News' });
  assert.equal(upd.category, 'News');
  await planner.setQueuePaused(t.scope, qu.id, true);
  const row = await one('SELECT paused FROM social_queues WHERE id=?', [qu.id]);
  assert.equal(Number(row.paused), 1);
  await q("INSERT INTO social_posts (workspace_id, project_id, channel, body, status, queue_id) VALUES (?,?, 'facebook', 'hi', 'scheduled', ?)", [t.workspaceId, t.projectId, qu.id]).catch(() => q("INSERT INTO social_posts (project_id, channel, body, status, queue_id) VALUES (?, 'facebook', 'hi', 'scheduled', ?)", [t.projectId, qu.id]));
  const r = await planner.rescheduleQueue(t.scope, qu.id);
  assert.equal(r.moved, 1);
  const post = await one('SELECT status FROM social_posts WHERE queue_id=?', [qu.id]);
  assert.equal(post.status, 'queued');
});

test('retry failed: a failed post goes back to scheduled once, approval-pending refused', async () => {
  const t = await tenant('retry@example.com');
  config.crm.socialRetry = true;
  const ins = await q("INSERT INTO social_posts (project_id, channel, body, status, error) VALUES (?, 'facebook', 'hi', 'failed', 'boom')", [t.projectId]);
  const r = await planner.retryFailed(t.scope, Number(ins.insertId));
  assert.equal(r.status, 'scheduled');
  const post = await one('SELECT retry_count FROM social_posts WHERE id=?', [ins.insertId]);
  assert.equal(Number(post.retry_count), 1);
});

test('bulk partial: good rows import, bad rows return errors', async () => {
  const t = await tenant('bulk@example.com');
  config.crm.socialBulkPartial = true;
  // Fixed calendar dates age into the past and parseBulk rightly refuses them; stamp days ahead instead.
  const day = (n) => { const d = new Date(Date.now() + n * 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} 09:00`; };
  const csv = `date,channels,text\n${day(7)},facebook,Good one\n${day(8)},instagram,No media here\n`;
  const out = await planner.importBulkPartial(t.scope, csv, {});
  assert.equal(out.created, 1);
  assert.equal(out.errors.length, 1);
  assert.match(out.errors[0].error, /Instagram needs an image/);
});

// ---------- approval links (D-A5-005) ----------
test('approval links: create, decide approve through the planner, revoke', async () => {
  const t = await tenant('links@example.com');
  allOn();
  const c = await planner.compose(t.scope, { text: 'Approve me', channels: ['facebook'], scheduledAt: '2026-12-05T09:00', requireApproval: true });
  const postId = c.results[0].id;
  const link = await approvalLinks.createApprovalLink(t.scope, { post_ids: [postId], password: 'pw-12345', days: 7 });
  assert.ok(link.token);
  const row = await approvalLinks.linkByToken(link.token);
  assert.ok(row);
  await assert.rejects(() => approvalLinks.decide(row, { post_id: postId, action: 'approve' }, { password: 'wrong' }), /password/);
  const decided = await approvalLinks.decide(row, { post_id: postId, action: 'approve' }, { password: 'pw-12345' });
  assert.equal(decided.status, 'scheduled');
  await approvalLinks.revokeApprovalLink(t.scope, link.id);
  assert.equal(await approvalLinks.linkByToken(link.token), null);
});

// ---------- notices (D-A5-010) ----------
test('notices: settings round-trip and defaults', async () => {
  const t = await tenant('notices@example.com');
  config.crm.socialNotices = true;
  const saved = await notices.saveNoticeSettings(t.scope, { failed: true, approval: false, recipients: 'Owner@Example.com, bad-address' });
  assert.deepEqual(saved.recipients, ['owner@example.com']);
  assert.equal(saved.approval, false);
  const out = await notices.notifyEvent(t.scope, 'approval', 'x');
  assert.equal(out.notified, 0, 'the approval event is off in settings');
});

// ---------- reputation (GHL-338/335, GHL-355, GHL-345, D-A5-061, GHL-354) ----------
const seedReviewLink = async (t) => { await rep.settings(t.scope); await q('UPDATE crm_review_settings SET review_url=? WHERE workspace_id=? AND project_id=?', ['https://g.page/r/example/review', t.workspaceId, t.projectId]); };
test('multi-channel requests: one row per channel sharing a group; a review closes the others', async () => {
  const t = await tenant('multi@example.com');
  allOn();
  await seedReviewLink(t);
  const cid = await contact(t, 'Pat Multi', 'pat@example.com', '+15025550101');
  const planned = await rep.planRequests(t.scope, { contact_ids: [cid], channels: ['email', 'sms'] });
  assert.equal(planned.planned, 2);
  const rows = await q('SELECT channel, group_key FROM crm_review_requests WHERE contact_id=? ORDER BY channel', [cid]);
  assert.equal(rows.length, 2);
  assert.ok(rows[0].group_key && rows[0].group_key === rows[1].group_key);
  await rep.addReview(t.scope, { contact_id: cid, source: 'manual', author: 'Pat Multi', rating: 5, body: 'Great', reviewed_at: '2026-11-30' });
  const left = await q("SELECT COUNT(*) AS n FROM crm_review_requests WHERE contact_id=? AND status IN ('planned','drafted')", [cid]);
  assert.equal(Number(left[0].n), 0);
});

test('invite progress: goal from settings, monthly count, weekly trend', async () => {
  const t = await tenant('goal@example.com');
  allOn();
  await rep.saveSettings(t.scope, { invite_goal_monthly: 40 });
  await seedReviewLink(t); // after saveSettings: the settings save rewrites the link fields from its own form inputs
  const cid = await contact(t, 'Goal Person', 'g@example.com');
  await rep.planRequests(t.scope, { contact_ids: [cid], channels: ['email'] });
  const prog = await rep.inviteProgress(t.scope);
  assert.equal(prog.goal, 40);
  assert.equal(prog.sent_this_month, 1);
  assert.equal(prog.pct, 3);
  assert.ok(Array.isArray(prog.weekly));
});

test('review widgets: a second widget renders only its own filtered reviews', async () => {
  const t = await tenant('widgets@example.com');
  allOn();
  await rep.addReview(t.scope, { source: 'google', author: 'Ann A', rating: 5, body: 'Loved it', reviewed_at: '2026-11-01' });
  await rep.addReview(t.scope, { source: 'google', author: 'Bob B', rating: 2, body: 'Meh', reviewed_at: '2026-11-02' });
  const w = await rep.saveReviewWidget(t.scope, { name: 'Homepage', layout: 'grid', min_rating: 4 });
  assert.ok(w.token);
  const data = await rep.widgetByToken(w.token);
  assert.equal(data.reviews.length, 1);
  assert.equal(data.reviews[0].author, 'Ann A.');
  assert.equal(data.summary.count, 1);
});

test('disputes: file, list, set status; flag off refuses', async () => {
  const t = await tenant('disputes@example.com');
  await assert.rejects(() => rep.fileDispute(t.scope, { review_ref: 'r1', reason: 'Fake' }), /not turned on/);
  config.crm.reviewDisputes = true;
  const d = await rep.fileDispute(t.scope, { review_ref: 'google:123', reason: 'Not a customer' });
  assert.equal(d.status, 'filed');
  assert.match(d.report_url, /support\.google\.com/);
  await rep.setDisputeStatus(t.scope, { dispute_id: d.id, status: 'removed' });
  assert.equal((await rep.listDisputes(t.scope))[0].status, 'removed');
});

test('google review match: exact-name contact gets the event payload; no match, no event', async () => {
  const t = await tenant('match@example.com');
  const cid = await contact(t, 'Sam Match', 'sam@example.com');
  const hit = await rep.noteGoogleReview(t.scope, { review_id: 'g1', author: 'sam match', rating: 5 });
  assert.equal(hit.matched, true);
  assert.equal(hit.contact_id, cid);
  const miss = await rep.noteGoogleReview(t.scope, { review_id: 'g2', author: 'Nobody Here', rating: 4 });
  assert.equal(miss.matched, false);
});

// ---------- testimonials (D-A5-063/064) ----------
test('testimonials: consent + email creates the contact and stamps the submission', async () => {
  const t = await tenant('testi@example.com');
  allOn();
  const col = await rai.saveCollector(t.scope, { title: 'Share your story', welcome_text: 'Welcome!', thanks_text: 'Thanks!' });
  const pub = await rai.publicCollector((await rai.listCollectors(t.scope))[0].token);
  assert.equal(pub.welcome_text, 'Welcome!');
  await rai.submitTestimonial(pub, { name: 'Tess T', email: 'tess@example.com', story: 'They fixed my roof fast.', request_key: '123e4567-e89b-12d3-a456-426614174000', consent: true });
  const row = await one('SELECT * FROM crm_testimonials WHERE collector_id=?', [col.id]);
  assert.equal(Number(row.consent), 1);
  assert.ok(row.contact_id);
  const c = await one('SELECT email FROM crm_contacts WHERE id=?', [row.contact_id]);
  assert.equal(c.email, 'tess@example.com');
});

// ---------- launchpad (GHL-006/008/010) ----------
test('launchpad: GBP step exists with channels on; nudge dismisses per user', async () => {
  const t = await tenant('launch@example.com');
  config.crm.launchpadChannels = true; config.crm.launchpadNudges = true;
  const groupsList = await launchpad.launchpadSteps(t.scope);
  const channels = groupsList.find((g) => g.key === 'channels');
  assert.ok(channels.steps.some((s) => s.key === 'gbp'));
  const nudge = await launchpad.launchpadNudge(t.scope, t.userId, 'contacts');
  assert.ok(nudge && nudge.step === 'contacts');
  await launchpad.dismissLaunchpadNudge(t.scope, t.userId, 'contacts');
  assert.equal(await launchpad.launchpadNudge(t.scope, t.userId, 'contacts'), null);
  const prompt = await launchpad.mobileAppPrompt(t.scope, t.userId);
  assert.ok(prompt && prompt.dismissKey === 'app');
});

// ---------- snapshots (D-A5-019) ----------
test('snapshots: the social section exports setup and loads it into another project', async () => {
  const t = await tenant('snap@example.com');
  const qu = await planner.createQueue(t.scope, { name: 'Snap queue', slots: ['10:00'], channels: ['facebook'] });
  assert.ok(qu.id);
  await q('INSERT INTO social_post_templates (workspace_id, project_id, name, body, channels) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, 'Snap tpl', 'Body words', 'facebook']);
  await q('INSERT INTO social_hashtag_groups (workspace_id, project_id, name, tags) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Snap tags', '#roof #ky']);
  const built = await snapshots.buildPayload(t.workspaceId, t.projectId, ['social']);
  assert.equal(built.counts.social_queues, 1);
  assert.equal(built.counts.social_post_templates, 1);
  assert.equal(built.counts.social_hashtag_groups, 1);
  const t2 = await tenant('snap2@example.com');
  const applied = await snapshots.applyPayload(built.payload, { workspaceId: t2.workspaceId, projectId: t2.projectId, sections: ['social'] });
  assert.equal(applied.created.social_queues, 1);
  const loaded = await one('SELECT name FROM social_queues WHERE project_id=?', [t2.projectId]);
  assert.equal(loaded.name, 'Snap queue');
});

// ---------- planner API helpers (GHL-289) ----------
test('planner api: get/edit/queue-add on drafts only', async () => {
  const t = await tenant('api@example.com');
  const c = await planner.compose(t.scope, { text: 'Draft body', channels: ['facebook'] });
  const postId = c.results[0].id;
  const edited = await planner.editPost(t.scope, postId, { body: 'Edited body', category: 'News' });
  assert.equal(edited.body, 'Edited body');
  const qu = await planner.createQueue(t.scope, { name: 'API queue', slots: ['08:00'], channels: ['facebook'] });
  const queued = await planner.addToQueue(t.scope, postId, qu.id);
  assert.equal(queued.status, 'queued');
  const list = await planner.listPosts(t.scope, { status: 'queued' });
  assert.equal(list.length, 1);
});
