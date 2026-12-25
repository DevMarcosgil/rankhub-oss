// test/social.w2.test.js - GHL parity wave 2, lane 13: Social Planner and Ad Manager against the real database.
// Nothing here reaches a network: every outside call goes through an injected fake, and the only posts "published" are
// published to a fake. Invented names and text throughout.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { enqueue, tick } = await import('../src/jobs.js');
const { saveProjectConnection } = await import('../src/connections.js');
const { withContext } = await import('../src/context.js');
const crm = await import('../src/crm/store.js');
const planner = await import('../src/social/planner.js');
const feeds = await import('../src/social/feeds.js');
const inbox = await import('../src/social/inbox.js');
const hooks = await import('../src/social/hooks.js');
const publish = await import('../src/jobs/social_publish.js');
const planTool = await import('../src/tools/social-planner.js');
const adConv = await import('../src/ads/conversions.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); publish.deps.netHttp = undefined; planTool.deps.http = undefined; planTool.deps.adsHttp = undefined; planTool.deps.fetchImpl = undefined; });

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const scope = { workspaceId, projectId, userId };
  const act = (tool, payload) => b.post(`/social/${tool}?format=json&project=${projectId}`, payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().extra.result; };
  const ctx = (fn) => withContext({ workspaceId, projectId }, fn);
  return { workspaceId, userId, projectId, scope, b, act, must, ctx };
}
async function member(t, email) {
  const id = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member'])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` });
  return { act: (tool, payload) => b.post(`/social/${tool}?format=json&project=${t.projectId}`, payload) };
}
const ahead = (days, hhmm = '10:00') => `${new Date(Date.now() + days * 86400000).toISOString().slice(0, 10)}T${hhmm}`;
const res = (body, { ok = true, status = 200 } = {}) => ({ ok, status, headers: { get: () => null }, json: async () => body });
async function drain(rounds = 6) { for (let i = 0; i < rounds; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; } }
const rowsOf = (sql, args = []) => q(sql, args);

// ---------- pages ----------
test('every Planner and Ad Manager tab renders, and both tools are in the Social menu', async () => {
  const a = await tenant('owner-a@example.com');
  for (const tab of ['calendar', 'compose', 'bulk', 'recurring', 'queues', 'feeds', 'approvals', 'comments', 'stats', 'accounts']) {
    const r = await a.b.get(`/social/planner?project=${a.projectId}&tab=${tab}`);
    assert.equal(r.statusCode, 200, `${tab}: ${r.body.slice(0, 200)}`);
    assert.match(r.body, /Social Planner/);
  }
  for (const tab of ['campaigns', 'forms', 'conversions']) {
    const r = await a.b.get(`/social/ad-manager?project=${a.projectId}&tab=${tab}`);
    assert.equal(r.statusCode, 200, `${tab}: ${r.body.slice(0, 200)}`);
    assert.match(r.body, /Ad Manager/);
    assert.match(r.body, /paused/);
  }
  const menu = await a.b.get(`/social/poster?project=${a.projectId}`);
  assert.match(menu.body, /\/social\/planner/);
  assert.match(menu.body, /\/social\/ad-manager/);
});

// ---------- compose ----------
test('compose: one post, per-network wording, networks that cannot take it are refused, daily caps hold', async () => {
  const a = await tenant('owner-a@example.com');
  const day = ahead(5);
  const r = await a.must('planner', { action: 'compose', text: 'Gutters hold up better when you clear them each fall.', text_x: 'Clear your gutters each fall.', channels: ['facebook', 'x'], scheduled_at: day });
  assert.deepEqual(r.results.map((x) => [x.channel, x.ok, x.status]), [['facebook', true, 'scheduled'], ['x', true, 'scheduled']]);
  const rows = await rowsOf('SELECT channel, body, status, group_id FROM social_posts ORDER BY id');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].group_id, rows[1].group_id, 'one compose, one group');
  assert.notEqual(rows[0].body, rows[1].body, 'each network keeps its own wording');
  // the same words on two networks: the second is refused before anything is written (the gate blocks identical text, SPL-G2)
  const same = await a.must('planner', { action: 'compose', text: 'Check the flashing around every chimney before winter.', channels: ['facebook', 'x'], scheduled_at: ahead(6) });
  assert.equal(same.results[0].ok, true);
  assert.equal(same.results[1].ok, false);
  assert.match(same.results[1].errors.join(' '), /SPL-G2/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_posts WHERE body LIKE "Check the flashing%"')).n), 1);
  // Instagram needs media; a Story needs media; X has a length limit
  const ig = await a.must('planner', { action: 'compose', text: 'Before and after of a new flat roof.', channels: ['instagram'], scheduled_at: ahead(7) });
  assert.match(ig.results[0].errors.join(' '), /image or a video/);
  const long = await a.must('planner', { action: 'compose', text: 'x'.repeat(281), channels: ['x'] });
  assert.match(long.results[0].errors.join(' '), /280/);
  // Facebook allows 2 posts a day: the third on one day is refused with the rule id
  const d = ahead(9);
  const r1 = await a.must('planner', { action: 'compose', text: 'First note about attic ventilation in summer.', channels: ['facebook'], scheduled_at: d });
  const r2 = await a.must('planner', { action: 'compose', text: 'Second note about soffit vents and airflow.', channels: ['facebook'], scheduled_at: d });
  const r3 = await a.must('planner', { action: 'compose', text: 'Third note about ridge vents and attic heat.', channels: ['facebook'], scheduled_at: d });
  assert.deepEqual([r1, r2, r3].map((x) => x.results[0].ok), [true, true, false]);
  assert.equal(r3.results[0].reason, 'cap');
  // preview writes nothing
  const before = Number((await one('SELECT COUNT(*) AS n FROM social_posts')).n);
  const pv = await a.must('planner', { action: 'preview', text: 'Preview only text for the planner page.', channels: ['facebook', 'bluesky'], text_bluesky: 'b'.repeat(301) });
  assert.equal(pv.length, 2);
  assert.equal(pv[1].ok, false);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_posts')).n), before);
});

test('compose is scoped to the project: another workspace cannot see or decide this one\'s posts', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  await a.must('planner', { action: 'compose', text: 'A private draft about our fall schedule.', channels: ['facebook'], scheduled_at: ahead(4), require_approval: '1' });
  const post = await one('SELECT id FROM social_posts');
  const denied = await b.act('planner', { action: 'approve', post_id: post.id });
  assert.equal(denied.statusCode, 404);
  assert.equal((await one('SELECT approval_status FROM social_posts WHERE id=?', [post.id])).approval_status, 'pending');
  const page = await b.b.get(`/social/planner?project=${b.projectId}&tab=approvals`);
  assert.doesNotMatch(page.body, /private draft/);
});

// ---------- approval ----------
test('approval: nothing is sent while a post waits; a member cannot decide; approval schedules it and the job then sends it', async () => {
  const a = await tenant('owner-a@example.com');
  await saveProjectConnection(a.workspaceId, a.projectId, 'x', { token: 'xtok-test-12345678' });
  const sent = [];
  publish.deps.netHttp = async (url, opts) => { sent.push({ url, auth: opts.headers.Authorization, body: JSON.parse(opts.body) }); return res({ data: { id: 'tw1' } }); };
  const c = await a.must('planner', { action: 'compose', text: 'Spring roof checks catch small leaks early.', channels: ['x'], scheduled_at: ahead(3), require_approval: '1' });
  assert.equal(c.results[0].status, 'pending approval');
  let row = await one('SELECT id, status, approval_status, scheduled_at, planned_at FROM social_posts');
  assert.deepEqual([row.status, row.approval_status, row.scheduled_at !== null, row.planned_at !== null], ['draft', 'pending', false, true]);
  // a hand "publish now" and the sweep both hold it
  await enqueue('social_publish', { key: `post:${row.id}`, postId: row.id }, { workspaceId: a.workspaceId, dedupe: true });
  await drain();
  assert.equal(sent.length, 0, 'nothing left the server');
  assert.equal((await one('SELECT status FROM social_posts WHERE id=?', [row.id])).status, 'draft');
  // a member cannot approve
  const m = await member(a, 'member-a@example.com');
  assert.equal((await m.act('planner', { action: 'approve', post_id: row.id })).statusCode, 403);
  assert.equal((await one('SELECT approval_status FROM social_posts WHERE id=?', [row.id])).approval_status, 'pending');
  // the owner approves: scheduled at the planned time
  const ap = await a.must('planner', { action: 'approve', post_id: row.id });
  assert.equal(ap.status, 'scheduled');
  row = await one('SELECT id, status, approval_status, scheduled_at, planned_at FROM social_posts WHERE id=?', [row.id]);
  assert.deepEqual([row.status, row.approval_status], ['scheduled', 'approved']);
  assert.equal(+new Date(row.scheduled_at), +new Date(row.planned_at));
  assert.equal((await a.act('planner', { action: 'approve', post_id: row.id })).statusCode, 404, 'a decided post cannot be decided twice');
  // its time comes: the job sends it to X with the saved token and records the id
  await q('UPDATE social_posts SET scheduled_at = NOW() - INTERVAL 1 MINUTE');
  await enqueue('social_publish', {});
  await drain();
  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /api\.x\.com\/2\/tweets$/);
  assert.equal(sent[0].auth, 'Bearer xtok-test-12345678');
  assert.equal(sent[0].body.text, 'Spring roof checks catch small leaks early.');
  const done = await one('SELECT status, external_id FROM social_posts');
  assert.deepEqual([done.status, done.external_id], ['published', 'tw1']);
});

test('rejecting keeps the post out of the queue for good', async () => {
  const a = await tenant('owner-a@example.com');
  await saveProjectConnection(a.workspaceId, a.projectId, 'x', { token: 'xtok-test-12345678' });
  let calls = 0;
  publish.deps.netHttp = async () => { calls++; return res({ data: { id: 'no' } }); };
  await a.must('planner', { action: 'compose', text: 'A post the reviewer will turn down today.', channels: ['x'], scheduled_at: ahead(3), require_approval: '1' });
  const id = (await one('SELECT id FROM social_posts')).id;
  await a.must('planner', { action: 'reject', post_id: id, reason: 'wrong season' });
  const row = await one('SELECT status, approval_status, error FROM social_posts');
  assert.deepEqual([row.status, row.approval_status], ['draft', 'rejected']);
  assert.match(row.error, /wrong season/);
  await enqueue('social_publish', { key: `post:${id}`, postId: id }, { workspaceId: a.workspaceId, dedupe: true });
  await drain();
  assert.equal(calls, 0);
  assert.equal((await a.act('planner', { action: 'approve', post_id: id })).statusCode, 404);
});

test('a network with no credential keeps the post queued and names what is missing', async () => {
  const a = await tenant('owner-a@example.com');
  let calls = 0;
  publish.deps.netHttp = async () => { calls++; return res({}); };
  await a.must('planner', { action: 'compose', text: 'Pin for the roof care board with a photo.', channels: ['pinterest'], media_url: 'https://cdn.example.com/roof.jpg', scheduled_at: ahead(2) });
  await q('UPDATE social_posts SET scheduled_at = NOW() - INTERVAL 1 MINUTE');
  await enqueue('social_publish', {});
  await drain();
  const row = await one('SELECT status, error FROM social_posts');
  assert.equal(row.status, 'scheduled');
  assert.match(row.error, /needs SOCIAL_PINTEREST_TOKEN, SOCIAL_PINTEREST_BOARD/);
  assert.equal(calls, 0);
});

// ---------- bulk CSV ----------
test('bulk CSV: a bad row stops the whole sheet; a good sheet creates every post, waiting for approval', async () => {
  const a = await tenant('owner-a@example.com');
  const bad = ['text,channels,date', `Valid line about gutter guards and leaf screens.,facebook,${ahead(4)}`, 'Second line,myspace,'].join('\n');
  const r = await a.must('planner', { action: 'bulk-import', csv: bad });
  assert.equal(r.created, 0);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].line, 3);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_posts')).n), 0, 'nothing was created');
  const good = ['text,channels,date,text_x', `Fall gutter cleaning keeps water off the fascia.,facebook;x,${ahead(5)},Gutter cleaning keeps water off fascia.`, `Ice dams form when attic heat melts roof snow.,x,${ahead(6)},`].join('\n');
  const g = await a.must('planner', { action: 'bulk-import', csv: good, require_approval: '1' });
  assert.equal(g.created, 3);
  const rows = await rowsOf('SELECT channel, status, approval_status FROM social_posts ORDER BY id');
  assert.equal(rows.length, 3);
  assert.ok(rows.every((x) => x.status === 'draft' && x.approval_status === 'pending'));
  // the check button reads the sheet and writes nothing
  const pv = await a.must('planner', { action: 'bulk-preview', csv: good });
  assert.equal(pv.rows.length, 2);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_posts')).n), 3);
});

// ---------- recurring ----------
test('recurring posts: written ahead once, edited as one, stopped as one', async () => {
  const a = await tenant('owner-a@example.com');
  const r = await a.must('planner', { action: 'recur-create', text: 'Weekly reminder: look at your gutters after storms.', channels: 'facebook', freq: 'weekly', every_n: '1', start_at: ahead(1) });
  assert.equal(r.created, 3, 'three weekly posts fall inside the 21 day horizon');
  const kids = () => rowsOf('SELECT status, body, recurrence_id FROM social_posts WHERE recurrence_id IS NOT NULL ORDER BY scheduled_at');
  assert.equal((await kids()).length, 3);
  assert.ok((await kids()).every((k) => k.status === 'scheduled'));
  const sweep = await planner.materializeRecurrences();
  assert.equal(sweep.created, 0, 'a second sweep writes nothing new');
  assert.equal((await kids()).length, 3);
  // editing the parent rewrites the children that have not gone out
  await a.must('planner', { action: 'recur-update', recurrence_id: r.id, text: 'Weekly reminder: check downspouts after storms.', channels: 'facebook', freq: 'weekly', every_n: '1', start_at: ahead(1), until_at: '' });
  const after = await kids();
  assert.equal(after.length, 3);
  assert.ok(after.every((k) => k.body === 'Weekly reminder: check downspouts after storms.'));
  // a sent child is left alone
  await q('UPDATE social_posts SET status="published", external_id="fb1", published_at=NOW() WHERE id=(SELECT id FROM (SELECT id FROM social_posts WHERE recurrence_id IS NOT NULL ORDER BY scheduled_at LIMIT 1) t)');
  await a.must('planner', { action: 'recur-stop', recurrence_id: r.id });
  const left = await kids();
  assert.equal(left.length, 1);
  assert.equal(left[0].status, 'published');
  assert.equal((await planner.materializeRecurrences()).created, 0, 'a stopped series writes nothing');
  // one network per series, and a bad repeat is refused
  assert.equal((await a.act('planner', { action: 'recur-create', text: 'Some text for two networks at once.', channels: ['facebook', 'x'], freq: 'daily', start_at: ahead(2) })).statusCode, 400);
  assert.equal((await a.act('planner', { action: 'recur-create', text: 'Some text with a bad repeat setting.', channels: 'facebook', freq: 'hourly', start_at: ahead(2) })).statusCode, 400);
});

// ---------- queues ----------
test('category queue: waiting posts take the next free slots in order; a network outside the queue is refused', async () => {
  const a = await tenant('owner-a@example.com');
  const qr = await a.must('planner', { action: 'queue-create', name: 'Roof care tips', slots: 'Mon 09:00\nWed 09:00\nFri 09:00', channels: 'facebook' });
  assert.ok(qr.id);
  const one1 = await a.must('planner', { action: 'compose', text: 'Tip one: trim branches that touch the roof.', channels: ['facebook'], queue_id: String(qr.id) });
  const two = await a.must('planner', { action: 'compose', text: 'Tip two: clear valleys of leaves and debris.', channels: ['facebook'], queue_id: String(qr.id) });
  assert.equal(one1.results[0].status, 'queued');
  assert.equal(two.results[0].status, 'queued');
  assert.equal((await a.act('planner', { action: 'compose', text: 'Tip for a network this queue does not serve.', channels: ['x'], queue_id: String(qr.id) })).statusCode, 400, 'x is not one of this queue\'s networks');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_posts WHERE channel="x"')).n), 0, 'nothing was queued for x');
  assert.equal(await planner.fillQueues(), 2);
  const rows = await rowsOf('SELECT status, scheduled_at, queue_id FROM social_posts WHERE queue_id IS NOT NULL ORDER BY id');
  assert.ok(rows.every((r) => r.status === 'scheduled' && new Date(r.scheduled_at).getUTCHours() === 9 && new Date(r.scheduled_at) > new Date()));
  assert.notEqual(+new Date(rows[0].scheduled_at), +new Date(rows[1].scheduled_at), 'two posts never share a slot');
  assert.ok(new Date(rows[0].scheduled_at) < new Date(rows[1].scheduled_at), 'oldest first');
  assert.equal(await planner.fillQueues(), 0);
  // closing a queue returns its waiting posts to drafts
  await a.must('planner', { action: 'compose', text: 'Tip three: check the seals around roof vents.', channels: ['facebook'], queue_id: String(qr.id) });
  await a.must('planner', { action: 'queue-close', queue_id: String(qr.id) });
  assert.equal((await one('SELECT status FROM social_posts WHERE body LIKE "Tip three%"')).status, 'draft');
});

// ---------- RSS ----------
test('RSS: the first check records, later checks draft each new item once, for approval', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await a.must('planner', { action: 'feed-add', url: 'https://feeds.example.com/blog.xml', channels: 'facebook' });
  assert.ok(f.id);
  const xml = (items) => `<rss><channel>${items.map(([t, l]) => `<item><title>${t}</title><link>${l}</link><guid>${l}</guid></item>`).join('')}</channel></rss>`;
  const A = ['Flat roof drainage basics for Kentucky winters', 'https://acmeroofing.example/blog/drainage'];
  const B = ['How to read a roofing estimate line by line', 'https://acmeroofing.example/blog/estimates'];
  const C = ['What to check after a hail storm this spring', 'https://acmeroofing.example/blog/hail'];
  const serve = (items) => async () => ({ ok: true, status: 200, text: async () => xml(items) });
  const row = () => one('SELECT * FROM social_rss_feeds WHERE id=?', [f.id]);
  const first = await feeds.pollFeed(await row(), { fetchImpl: serve([A, B]) });
  assert.deepEqual([first.baseline, first.drafted, first.recorded], [true, 0, 2]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_posts')).n), 0, 'nothing from the first check');
  const second = await feeds.pollFeed(await row(), { fetchImpl: serve([C, A, B]) });
  assert.equal(second.drafted, 1);
  const post = await one('SELECT body, approval_status, status, rss_feed_id FROM social_posts');
  assert.match(post.body, /What to check after a hail storm/);
  assert.match(post.body, /acmeroofing.example\/blog\/hail/);
  assert.deepEqual([post.approval_status, post.status, Number(post.rss_feed_id)], ['pending', 'draft', f.id]);
  assert.equal((await feeds.pollFeed(await row(), { fetchImpl: serve([C, A, B]) })).drafted, 0, 'an item is drafted once');
  // a feed that cannot be read records why and writes nothing
  const bad = await feeds.pollFeed(await row(), { fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }) });
  assert.match(bad.error, /503/);
  assert.match((await row()).last_error, /503/);
  // the default fetcher only reaches public hosts
  const priv = await feeds.addFeed(a.scope, { url: 'http://127.0.0.1/feed.xml', channels: 'facebook' });
  const pr = await feeds.pollFeed(await one('SELECT * FROM social_rss_feeds WHERE id=?', [priv.id]));
  assert.ok(pr.error, 'a private address is refused');
  // two networks for one feed are refused (the gate blocks identical text)
  assert.equal((await a.act('planner', { action: 'feed-add', url: 'https://feeds.example.com/two.xml', channels: ['facebook', 'x'] })).statusCode, 400);
  // another workspace cannot poll or remove it
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act('planner', { action: 'feed-remove', feed_id: f.id })).statusCode, 404);
  assert.equal((await b.act('planner', { action: 'feed-poll', feed_id: f.id })).statusCode, 404);
});

// ---------- comments inbox + triggers ----------
async function save(a, name, definition) {
  const w = (await a.b.post(`/crm/workflows?format=json&project=${a.projectId}`, { action: 'create-workflow', name })).json().result;
  const r = await a.b.post(`/crm/workflows?format=json&project=${a.projectId}`, { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify(definition) });
  return { w, r };
}
async function build(a, name, trigger, filters = {}) {
  const { w, r } = await save(a, name, { trigger: { type: trigger, filters }, steps: [{ id: 't', type: 'add_task', config: { title: name } }] });
  assert.equal(r.statusCode, 200, r.body);
  const p = await a.b.post(`/crm/workflows?format=json&project=${a.projectId}`, { action: 'publish', workflow_id: w.id });
  assert.equal(p.statusCode, 200, p.body);
  return w;
}
const runs = async (w) => Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w.id])).n);

test('comments: stored once, the commenter becomes one contact, own replies are ignored, and the trigger filters on post and keyword', async () => {
  const a = await tenant('owner-a@example.com');
  const any = await build(a, 'Any comment', 'facebook_comment_s_on_a_post');
  const quote = await build(a, 'Quote asked', 'facebook_comment_s_on_a_post', { keyword: 'quote|estimate' });
  const post9 = await build(a, 'One post only', 'facebook_comment_s_on_a_post', { post_id: 'PG_9' });
  const ig = await build(a, 'Instagram comment', 'instagram_comment_s_on_a_post');
  const c1 = { network: 'facebook', postExternalId: 'PG_9', externalId: 'c1', authorId: 'u1', authorName: 'Pat Neighbor', text: 'Can I get a quote for my porch roof?', at: '2026-10-19T10:00:00Z' };
  assert.equal((await inbox.recordComment(a.scope, c1)).stored, true);
  assert.equal((await inbox.recordComment(a.scope, c1)).duplicate, true, 'the same comment is stored once');
  await inbox.recordComment(a.scope, { ...c1, externalId: 'c2', postExternalId: 'PG_3', text: 'Lovely work on that roof.' });
  await inbox.recordComment(a.scope, { ...c1, externalId: 'c3', authorId: 'PAGE1', authorName: 'Our Page', text: 'Thanks for asking!' }, { selfIds: ['PAGE1'] });
  await inbox.recordComment(a.scope, { network: 'facebook', postExternalId: 'PG_3', externalId: 'c4', authorId: 'u2', authorName: 'Dana Lee', text: 'Lovely work on that roof too.' });
  await inbox.recordComment(a.scope, { network: 'instagram', postExternalId: 'M1', externalId: 'i1', authorId: 'ig_pat', authorName: 'pat_ig', text: 'Do you do metal roofs?' });
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_comments')).n), 5);
  const contacts = await rowsOf('SELECT name, source FROM crm_contacts ORDER BY id');
  assert.deepEqual(contacts.map((c) => c.name), ['Pat Neighbor', 'Dana Lee', 'pat_ig'], 'same person, one contact; our own page is not a contact');
  assert.equal(await runs(any), 2, 'one run for each person who commented (a workflow runs once per contact)');
  assert.equal(await runs(quote), 1, 'only the person whose comment says quote');
  assert.equal(await runs(post9), 1, 'only the chosen post');
  assert.equal(await runs(ig), 1);
  const own = await one('SELECT status, contact_id FROM social_comments WHERE external_id="c3"');
  assert.deepEqual([own.status, own.contact_id], ['handled', null]);
  // the inbox lists them, draft a reply, mark handled
  const list = await inbox.listComments(a.scope, { status: 'new' });
  assert.equal(list.length, 4);
  await a.must('planner', { action: 'comment-draft', comment_id: list[0].id, reply: 'Thanks! We will message you.' });
  await a.must('planner', { action: 'comment-handled', comment_id: list[0].id });
  assert.equal((await inbox.listComments(a.scope, { status: 'new' })).length, 3);
  // another workspace sees none of it
  const b = await tenant('owner-b@example.com');
  assert.equal((await inbox.listComments(b.scope)).length, 0);
  assert.equal((await b.act('planner', { action: 'comment-handled', comment_id: list[1].id })).statusCode, 404);
});

test('Facebook comment pull and reply use the connected Page token; a reply goes out once, and only for an admin', async () => {
  const a = await tenant('owner-a@example.com');
  await saveProjectConnection(a.workspaceId, a.projectId, 'meta', { token: 'pagetok-12345678', pageId: '12345' });
  const calls = [];
  planTool.deps.http = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', auth: opts.headers?.Authorization, body: opts.body ? JSON.parse(opts.body) : null });
    if (/comments\.limit/.test(url)) return res({ data: [{ id: '12345_9', comments: { data: [{ id: 'c9', message: 'Nice work on the porch roof', from: { id: 'u9', name: 'Lee Ortiz' }, created_time: '2026-10-19T10:00:00+0000' }, { id: 'c10', message: 'Page replied', from: { id: '12345', name: 'Our Page' }, created_time: '2026-10-19T10:05:00+0000' }] } }] });
    if (/\/c9\/comments$/.test(url)) return res({ id: 'c9_reply' });
    return res({}, { ok: false, status: 404 });
  };
  const pull = await a.must('planner', { action: 'comments-pull', network: 'facebook' });
  assert.deepEqual([pull.read, pull.stored], [2, 2]);
  assert.equal(calls[0].auth, 'Bearer pagetok-12345678', 'the token travels in a header, never in the URL');
  assert.ok(!calls[0].url.includes('pagetok'));
  const c9 = await one('SELECT id, contact_id FROM social_comments WHERE external_id="c9"');
  assert.ok(c9.contact_id);
  assert.equal((await one('SELECT status FROM social_comments WHERE external_id="c10"')).status, 'handled', 'the Page\'s own comment needs nothing');
  // Instagram is not connected: the pull says what it needs
  const ig = await a.act('planner', { action: 'comments-pull', network: 'instagram' });
  assert.equal(ig.statusCode, 409);
  assert.match(ig.json().flash, /META_IG_USER_ID/);
  // reply: needs a draft first
  assert.equal((await a.act('planner', { action: 'comment-send', comment_id: c9.id })).statusCode, 400);
  await a.must('planner', { action: 'comment-draft', comment_id: c9.id, reply: 'Thank you, Lee.' });
  const m = await member(a, 'member-a@example.com');
  assert.equal((await m.act('planner', { action: 'comment-send', comment_id: c9.id })).statusCode, 403);
  await a.must('planner', { action: 'comment-send', comment_id: c9.id });
  const post = calls.filter((c) => c.method === 'POST');
  assert.equal(post.length, 1);
  assert.equal(post[0].body.message, 'Thank you, Lee.');
  assert.equal((await a.act('planner', { action: 'comment-send', comment_id: c9.id })).statusCode, 409, 'a comment is answered once');
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
});

// ---------- post sync + statistics ----------
test('post sync and statistics read the connected Page and store what the network returns', async () => {
  const a = await tenant('owner-a@example.com');
  await saveProjectConnection(a.workspaceId, a.projectId, 'meta', { token: 'pagetok-12345678', pageId: '12345' });
  planTool.deps.http = async (url) => {
    if (/\/insights\?/.test(url)) return res({ data: [{ name: 'page_follows', values: [{ value: 120, end_time: '2026-10-19' }] }] });
    if (/insights\.metric/.test(url)) return res({ data: [{ id: '12345_9', insights: { data: [{ name: 'post_clicks', values: [{ value: 7 }] }] } }] });
    if (/\/posts\?/.test(url)) return res({ data: [{ id: '12345_9', message: 'Our fall tune-up week is here.', created_time: '2026-10-01T10:00:00+0000', permalink_url: 'https://www.facebook.com/12345/posts/9' }] });
    return res({}, { ok: false, status: 404 });
  };
  const sync = await a.must('planner', { action: 'sync-posts' });
  assert.equal(sync.imported, 1);
  assert.ok(sync.notes.some((n) => /Instagram: needs/.test(n)));
  assert.equal((await a.must('planner', { action: 'sync-posts' })).imported, 0, 'imported once');
  const row = await one('SELECT status, external_id, channel FROM social_posts');
  assert.deepEqual([row.status, row.external_id, row.channel], ['published', '12345_9', 'facebook']);
  const st = await a.must('planner', { action: 'refresh-stats' });
  assert.ok(st.stored >= 2);
  assert.ok(st.notes.some((n) => /LinkedIn: needs SOCIAL_LINKEDIN_TOKEN/.test(n)));
  const latest = await inbox.latestStats(a.scope);
  assert.ok(latest.some((r) => r.scope === 'page' && r.metric === 'page_follows' && Number(r.value) === 120));
  assert.ok(latest.some((r) => r.scope === 'post' && r.ref === '12345_9' && r.metric === 'post_clicks' && Number(r.value) === 7));
  const b = await tenant('owner-b@example.com');
  assert.equal((await inbox.latestStats(b.scope)).length, 0);
});

// ---------- review to post, AI draft ----------
test('review to post: 4 and 5 star only, reviewer shortened, and the draft waits for approval', async () => {
  const a = await tenant('owner-a@example.com');
  const ins = (rating, body, ext) => q("INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at) VALUES (?,?,?,?,?,?,?,CURDATE())", [a.workspaceId, a.projectId, 'google', ext, 'Jordan Ellis Smith', rating, body]);
  const good = (await ins(5, 'The crew fixed our leak in one visit and cleaned up well.', 'r1')).insertId;
  const low = (await ins(2, 'Slow to return calls.', 'r2')).insertId;
  const r = await a.must('planner', { action: 'review-to-post', review_id: good, channels: 'facebook' });
  assert.equal(r.results[0].ok, true);
  const post = await one('SELECT body, status, approval_status FROM social_posts');
  assert.match(post.body, /The crew fixed our leak in one visit/);
  assert.match(post.body, /Jordan S\., Google review, 5 stars/);
  assert.doesNotMatch(post.body, /Ellis/);
  assert.deepEqual([post.status, post.approval_status], ['draft', 'pending']);
  assert.equal((await a.act('planner', { action: 'review-to-post', review_id: low, channels: 'facebook' })).statusCode, 400);
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act('planner', { action: 'review-to-post', review_id: good, channels: 'facebook' })).statusCode, 404, 'another workspace\'s review');
});

test('AI draft: sized to the network, brand-neutral prompt, returned as text only', async () => {
  const a = await tenant('owner-a@example.com');
  const seen = [];
  const complete = async (args) => { seen.push(args); return { text: 'z'.repeat(400), model: 'fake-model' }; };
  const r = await inbox.draftWithAi(a.scope, { topic: 'fall gutter cleaning', network: 'x' }, { complete });
  assert.equal(r.text.length, 280, 'cut to the network limit');
  assert.match(seen[0].system, /Maximum 280 characters/);
  assert.match(seen[0].system, /no invented prices/);
  assert.match(seen[0].user, /fall gutter cleaning/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_posts')).n), 0, 'nothing is saved');
  await assert.rejects(() => inbox.draftWithAi(a.scope, { topic: '', network: 'x' }, { complete }), /what the post is about/);
  planTool.deps.complete = async () => ({ text: 'Clear gutters this fall.', model: 'fake' });
  const viaTool = await a.must('planner', { action: 'ai-draft', topic: 'gutters', network: 'x' });
  assert.equal(viaTool.text, 'Clear gutters this fall.');
  planTool.deps.complete = undefined;
});

// ---------- webhooks ----------
const signed = (secret, raw) => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
test('Meta webhook: the handshake echoes the challenge, an unsigned or badly signed post is refused, a signed comment lands in this project only', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const secret = 'abcdefghijklmnop1234';
  const made = await a.must('planner', { action: 'hook-create', kind: 'meta', name: 'Facebook', app_secret: secret });
  const url = `/hooks/social/${made.token}`;
  assert.match(made.token, /^[a-f0-9]{32}$/);
  assert.equal((await one('SELECT secret_sealed FROM social_hooks')).secret_sealed.includes(secret), false, 'the app secret is stored sealed');
  const hs = await app.inject({ method: 'GET', url: `${url}?hub.mode=subscribe&hub.verify_token=${made.token}&hub.challenge=777` });
  assert.deepEqual([hs.statusCode, hs.body], [200, '777']);
  assert.equal((await app.inject({ method: 'GET', url: `${url}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=777` })).statusCode, 403);
  const payload = JSON.stringify({ entry: [{ id: 'PAGE1', changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: 'c1', post_id: 'p1', message: 'Is this still open?', from: { id: 'u1', name: 'Pat Neighbor' }, created_time: 1793000000 } }, { field: 'feed', value: { item: 'comment', verb: 'add', comment_id: 'c2', post_id: 'p1', message: 'Thanks for visiting', from: { id: 'PAGE1', name: 'Our Page' }, created_time: 1793000100 } }, { field: 'comments', value: { id: 'ig1', text: 'Love this', from: { id: 'igu', username: 'pat_ig' }, media: { id: 'm1' } } }] }] });
  const post = (headers = {}, body = payload) => app.inject({ method: 'POST', url, payload: body, headers: { 'content-type': 'application/json', ...headers } });
  assert.equal((await post()).statusCode, 403, 'no signature');
  assert.equal((await post({ 'x-hub-signature-256': signed('not-the-secret-0000', payload) })).statusCode, 403, 'wrong secret');
  assert.equal((await post({ 'x-hub-signature-256': signed(secret, payload) }, payload.replace('Is this', 'Was this'))).statusCode, 403, 'a changed body');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_comments')).n), 0);
  const good = await post({ 'x-hub-signature-256': signed(secret, payload) });
  assert.equal(good.statusCode, 200, good.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_comments WHERE project_id=?', [a.projectId])).n), 3);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_comments WHERE project_id=?', [b.projectId])).n), 0, 'never another project');
  assert.equal((await one('SELECT status FROM social_comments WHERE external_id="c2"')).status, 'handled');
  assert.equal((await post({ 'x-hub-signature-256': signed(secret, payload) })).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM social_comments')).n), 3, 'a retry by Meta stores nothing twice');
  // a hook with no app secret refuses everything; a hook turned off and a bad token answer 404
  await q('UPDATE social_hooks SET secret_sealed=NULL');
  assert.equal((await post({ 'x-hub-signature-256': signed(secret, payload) })).statusCode, 503);
  await q('UPDATE social_hooks SET active=0');
  assert.equal((await post({ 'x-hub-signature-256': signed(secret, payload) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/hooks/social/' + 'f'.repeat(32), payload: '{}', headers: { 'content-type': 'application/json' } })).statusCode, 404);
  // only an owner or admin makes one
  const m = await member(a, 'member-a@example.com');
  assert.equal((await m.act('planner', { action: 'hook-create', kind: 'meta', name: 'x', app_secret: secret })).statusCode, 403);
});

test('Google Ads lead form webhook: the key is checked, the lead becomes a contact once, a test post makes nothing, and the trigger fires', async () => {
  const a = await tenant('owner-a@example.com');
  const wf = await build(a, 'Google lead', 'google_lead_form_submitted');
  const made = await a.must('planner', { action: 'hook-create', kind: 'google_lead', name: 'Lead form' });
  assert.ok(made.googleKey && made.googleKey.length >= 20);
  const url = `/hooks/social/${made.token}`;
  const lead = (key, extra = {}) => ({ google_key: key, lead_id: 'L1', form_id: '77', campaign_id: '5', gcl_id: 'gclid-abc', user_column_data: [{ column_id: 'FULL_NAME', string_value: 'Sam Rivera' }, { column_id: 'EMAIL', string_value: 'sam.rivera@rankhub-fixtures.com' }, { column_id: 'PHONE_NUMBER', string_value: '(859) 555-0188' }], ...extra });
  const post = (body) => app.inject({ method: 'POST', url, payload: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  assert.equal((await post(lead('wrong-key'))).statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts')).n), 0);
  const test = await post(lead(made.googleKey, { is_test: true }));
  assert.equal(test.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts')).n), 0, 'a Google test post makes no contact');
  const r = await post(lead(made.googleKey));
  assert.equal(r.statusCode, 200, r.body);
  await post(lead(made.googleKey, { lead_id: 'L2' }));
  await drain();
  const contacts = await rowsOf('SELECT name, email, source FROM crm_contacts');
  assert.deepEqual(contacts.map((c) => [c.name, c.email, c.source]), [['Sam Rivera', 'sam.rivera@rankhub-fixtures.com', 'google_ads']], 'the same person is one contact');
  assert.equal(await runs(wf), 1, 'the workflow runs once for that contact');
  const ev = await rowsOf('SELECT payload FROM crm_workflow_events WHERE event_type="google_lead_form_submitted" ORDER BY id');
  assert.equal(ev.length, 2);
  assert.equal((typeof ev[0].payload === 'string' ? JSON.parse(ev[0].payload) : ev[0].payload).gclid, 'gclid-abc');
  // a lead with neither email nor phone acknowledges but makes no contact
  const none = await post({ google_key: made.googleKey, lead_id: 'L3', user_column_data: [{ column_id: 'FULL_NAME', string_value: 'No Contact' }] });
  assert.equal(none.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts')).n), 1);
});

// ---------- Ad Manager ----------
const metaForm = (extra = {}) => ({ action: 'ad-save', platform: 'meta', name: 'Spring roof check', objective: 'OUTCOME_LEADS', adset_name: 'Richmond', daily_budget_dollars: '15', countries: 'US', age_min: '25', age_max: '60', lat: '37.7479', lng: '-84.2947', radius_miles: '20', ad1_name: 'Ad A', ad1_message: 'A roof check this week.', ad1_headline: 'Roof check', ad1_link: 'https://acmeroofing.example/free-roof-check', ad1_cta: 'GET_QUOTE', ...extra });

test('Ad Manager: a Meta campaign is a draft, is refused without a credential, and when sent is created paused only', async () => {
  const a = await tenant('owner-a@example.com');
  const saved = await a.must('ad-manager', metaForm());
  assert.deepEqual(saved.errors, []);
  const camp = await one('SELECT * FROM ad_campaigns');
  assert.deepEqual([camp.status, camp.platform, camp.daily_budget_cents], ['draft', 'meta', 1500]);
  // no credential: refused, nothing sent, still a draft
  let calls = 0;
  planTool.deps.adsHttp = async () => { calls++; return res({ id: 'x' }); };
  const noKey = await a.act('ad-manager', { action: 'ad-send', campaign_id: camp.id });
  assert.equal(noKey.statusCode, 409);
  assert.match(noKey.json().flash, /ADS_META_TOKEN/);
  assert.equal(calls, 0);
  assert.equal((await one('SELECT status FROM ad_campaigns')).status, 'draft');
  // credential saved: a member still cannot send; the owner can
  await saveProjectConnection(a.workspaceId, a.projectId, 'adsmeta', { token: 'adtok-1234567890', adAccountId: '123456789', pageId: '987654321' });
  const m = await member(a, 'member-a@example.com');
  planTool.deps.adsHttp = null;
  const sent = [];
  let n = 0;
  planTool.deps.adsHttp = async (url, opts) => { sent.push({ url, auth: opts.headers.Authorization, body: JSON.parse(opts.body) }); return res({ id: `m${++n}` }); };
  assert.equal((await m.act('ad-manager', { action: 'ad-send', campaign_id: camp.id })).statusCode, 403);
  assert.equal(sent.length, 0);
  await a.must('ad-manager', { action: 'ad-send', campaign_id: camp.id });
  assert.equal(sent.length, 4, 'campaign, ad set, creative, ad');
  assert.ok(sent.every((s) => s.auth === 'Bearer adtok-1234567890' && s.url.startsWith('https://graph.facebook.com/')));
  assert.ok(sent.every((s) => s.body.status === undefined || s.body.status === 'PAUSED'), 'every object is paused');
  assert.ok(!JSON.stringify(sent).includes('ACTIVE'));
  const done = await one('SELECT status, external_ids FROM ad_campaigns');
  assert.equal(done.status, 'submitted');
  assert.equal(JSON.parse(done.external_ids).campaign, 'm1');
  assert.equal((await a.act('ad-manager', { action: 'ad-send', campaign_id: camp.id })).statusCode, 409, 'sent once');
  assert.equal(sent.length, 4);
  assert.equal((await a.act('ad-manager', { action: 'ad-delete', campaign_id: camp.id })).statusCode, 404, 'a sent campaign is managed in the ad platform');
});

test('Ad Manager: ad text passes the publish gate; limits and housing rules keep a draft from being sent', async () => {
  const a = await tenant('owner-a@example.com');
  await saveProjectConnection(a.workspaceId, a.projectId, 'adsmeta', { token: 'adtok-1234567890', adAccountId: '123456789', pageId: '987654321' });
  let calls = 0;
  planTool.deps.adsHttp = async () => { calls++; return res({ id: 'x' }); };
  // a phone number that is not ours is a claim the gate stops
  await a.must('ad-manager', metaForm({ name: 'Phone claim', ad1_message: 'Call 859-555-0100 for a roof check.' }));
  const phone = await one('SELECT id FROM ad_campaigns WHERE name="Phone claim"');
  const blocked = await a.act('ad-manager', { action: 'ad-send', campaign_id: phone.id });
  assert.equal(blocked.statusCode, 409);
  assert.match(blocked.json().flash, /publish gate/);
  // housing needs a 15 mile radius: the draft saves with the problem and cannot be sent
  const h = await a.must('ad-manager', { ...metaForm({ name: 'Housing', special_ad_categories: 'HOUSING', radius_miles: '5', age_min: '18', age_max: '65' }) });
  assert.ok(h.errors.some((e) => /15 miles/.test(e)));
  const hid = (await one('SELECT id FROM ad_campaigns WHERE name="Housing"')).id;
  const nope = await a.act('ad-manager', { action: 'ad-send', campaign_id: hid });
  assert.equal(nope.statusCode, 400);
  assert.match(nope.json().flash, /Fix these first/);
  // an ad over the limits is a draft with errors, not a request
  const many = JSON.stringify({ name: 'Too many', objective: 'OUTCOME_TRAFFIC', adsets: Array.from({ length: 11 }, (_, i) => ({ name: `s${i}`, daily_budget_cents: 500, targeting: { countries: ['US'] }, ads: [{ message: 'A roof check.', link: 'https://acmeroofing.example/x' }] })) });
  const tm = await a.must('ad-manager', { action: 'ad-save', platform: 'meta', spec_json: many });
  assert.ok(tm.errors.some((e) => /at most 10 ad sets/.test(e)));
  assert.equal(calls, 0, 'nothing reached the ad platform');
  // another workspace cannot read or send it
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act('ad-manager', { action: 'ad-send', campaign_id: phone.id })).statusCode, 404);
});

test('Ad Manager: Google Search needs the developer token and sends nothing without it', async () => {
  const a = await tenant('owner-a@example.com');
  const gf = { action: 'ad-save', platform: 'google', name: 'Roof repair search', daily_budget_dollars: '20', group_name: 'Repair', cpc_dollars: '1.50', match_type: 'PHRASE', keywords: 'roof repair richmond ky', ad1_headlines: 'Roof repair\nFree inspection\nLocal roofers', ad1_descriptions: 'Leaks fixed fast by a local crew.\nSchedule a roof check today.', ad1_url: 'https://acmeroofing.example/roof-repair' };
  const saved = await a.must('ad-manager', gf);
  assert.deepEqual(saved.errors, []);
  let calls = 0;
  planTool.deps.adsHttp = async () => { calls++; return res({}); };
  const id = (await one('SELECT id FROM ad_campaigns')).id;
  const r = await a.act('ad-manager', { action: 'ad-send', campaign_id: id });
  assert.equal(r.statusCode, 409);
  assert.match(r.json().flash, /ADS_GOOGLE_DEVELOPER_TOKEN/);
  assert.equal(calls, 0);
  await saveProjectConnection(a.workspaceId, a.projectId, 'adsgoogle', { token: 'gtok-123456', developerToken: 'dev-123456', customerId: '1234567890' });
  const sent = [];
  planTool.deps.adsHttp = async (url, opts) => { sent.push({ url, h: opts.headers, body: JSON.parse(opts.body) }); return res({ results: [{ resourceName: `customers/1234567890/r/${sent.length}` }] }); };
  await a.must('ad-manager', { action: 'ad-send', campaign_id: id });
  assert.equal(sent.length, 5);
  assert.ok(sent.every((s) => s.h['developer-token'] === 'dev-123456'));
  assert.ok(!JSON.stringify(sent.filter((s) => !/adGroupCriteria/.test(s.url))).includes('"ENABLED"'), 'only keywords are enabled; the campaign, group and ad are paused');
});

test('Ad Manager: lead forms are drafts; creating one needs the Facebook Page token', async () => {
  const a = await tenant('owner-a@example.com');
  const bad = await a.act('ad-manager', { action: 'lead-form-save', name: 'Quote form', questions: ['EMAIL'] });
  assert.equal(bad.statusCode, 400, 'a privacy link is required');
  await a.must('ad-manager', { action: 'lead-form-save', name: 'Quote form', questions: ['FULL_NAME', 'EMAIL', 'PHONE'], privacy_url: 'https://acmeroofing.example/privacy' });
  const f = await one('SELECT id, status FROM ad_lead_forms');
  assert.equal(f.status, 'draft');
  let calls = 0;
  planTool.deps.adsHttp = async (url, opts) => { calls++; return res({ id: 'form_1' }); };
  const noPage = await a.act('ad-manager', { action: 'lead-form-send', form_id: f.id });
  assert.equal(noPage.statusCode, 409);
  assert.equal(calls, 0);
  await saveProjectConnection(a.workspaceId, a.projectId, 'meta', { token: 'pagetok-12345678', pageId: '12345' });
  await a.must('ad-manager', { action: 'lead-form-send', form_id: f.id });
  const row = await one('SELECT status, external_id FROM ad_lead_forms');
  assert.deepEqual([row.status, row.external_id], ['created', 'form_1']);
});

test('Conversions: queued with hashed identifiers only, sent only with credentials, never across workspaces', async () => {
  const a = await tenant('owner-a@example.com');
  const cid = (await crm.createContactTx(a.scope, { name: 'Sam Rivera', email: 'Sam.Rivera@Example.com', phone: '(859) 555-0188' })).id;
  const q1 = await a.must('ad-manager', { action: 'conv-queue', platform: 'meta', contact_id: cid, event_name: 'Lead', value_cents: '25000', event_id: 'lead-1' });
  assert.equal(q1.queued, true);
  assert.equal((await a.must('ad-manager', { action: 'conv-queue', platform: 'meta', contact_id: cid, event_name: 'Lead', event_id: 'lead-1' })).queued, false, 'the same event id is queued once');
  const row = await one('SELECT user_data, status FROM ad_conversions');
  assert.equal(row.status, 'queued');
  assert.ok(!/@|sam\.rivera|\(/i.test(row.user_data), 'no plain email or phone is stored');
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  assert.equal(JSON.parse(row.user_data).em, sha('sam.rivera@example.com'));
  assert.equal(JSON.parse(row.user_data).ph, sha('18595550188'));
  assert.equal((await a.act('ad-manager', { action: 'conv-queue', platform: 'google', contact_id: cid, event_name: 'Lead' })).statusCode, 400, 'Google needs the click id');
  // no credential: nothing is sent, the event stays queued
  let sentBody = null;
  planTool.deps.adsHttp = async (url, opts) => { sentBody = JSON.parse(opts.body); return res({ events_received: 1 }); };
  const noKey = await a.act('ad-manager', { action: 'conv-flush', platform: 'meta' });
  assert.equal(noKey.statusCode, 409);
  assert.equal(sentBody, null);
  assert.equal((await one('SELECT status FROM ad_conversions')).status, 'queued');
  await saveProjectConnection(a.workspaceId, a.projectId, 'adsmeta', { token: 'adtok-1234567890', adAccountId: '123456789', pageId: '987654321', pixelId: '5550001' });
  await a.must('ad-manager', { action: 'conv-flush', platform: 'meta' });
  assert.equal(sentBody.data.length, 1);
  assert.deepEqual(sentBody.data[0].user_data.em, [sha('sam.rivera@example.com')]);
  assert.equal(sentBody.data[0].custom_data.value, 250);
  assert.equal(sentBody.data[0].event_id, 'lead-1');
  assert.ok(!JSON.stringify(sentBody).includes('Example.com'));
  assert.equal((await one('SELECT status FROM ad_conversions')).status, 'sent');
  // another workspace cannot queue an event for this contact
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act('ad-manager', { action: 'conv-queue', platform: 'meta', contact_id: cid, event_name: 'Lead' })).statusCode, 404);
  assert.equal((await adConv.listConversions(b.scope)).length, 0);
});
