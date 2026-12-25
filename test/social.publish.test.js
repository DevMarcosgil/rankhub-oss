import { browserRequest } from './helpers.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

for (const key of ['META_PAGE_TOKEN', 'META_PAGE_ID', 'YOUTUBE_API_KEY', 'GOOGLE_API_KEY', 'PSI_API_KEY']) {
  delete process.env[key];
}

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { tick } = await import('../src/jobs.js');
const publish = await import('../src/jobs/social_publish.js');
const { config } = await import('../src/config.js');
const { getTool } = await import('../src/tools/registry.js');
const { PLANS } = await import('../src/plans.js');

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  // routes/extra.js is registered by buildApp() since the phase-E merge
});
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signupWithProject() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 's@example.com', password: 'longenough123', name: 'S', workspace: 'S Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', location_code: '2840' } });
  const project = await one('SELECT * FROM projects');
  return { cookie, project };
}

test('poster queues a draft and a scheduled post; without META they are held with an honest note', async () => {
  const { cookie, project } = await signupWithProject();
  let res = await browserRequest(app, { method: 'POST', url: '/x/social/posts', headers: { cookie }, payload: { project: String(project.id), body: 'New roof season tips', channel: 'facebook' } });
  assert.equal(res.statusCode, 302);
  res = await browserRequest(app, { method: 'POST', url: '/x/social/posts', headers: { cookie }, payload: { project: String(project.id), body: 'Scheduled post', channel: 'facebook', scheduled_at: '2026-01-01T10:00' } });
  assert.equal(res.statusCode, 302);
  const rows = await q('SELECT status, scheduled_at FROM social_posts ORDER BY id');
  assert.deepEqual(rows.map((r) => r.status), ['draft', 'scheduled']);
  const page = await app.inject({ method: 'GET', url: '/social/poster', headers: { cookie } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /META_PAGE_TOKEN/);
  assert.match(page.body, /Scheduled post/);
  // job with no token: scheduled post stays scheduled, error names the env vars
  const { enqueue } = await import('../src/jobs.js');
  await enqueue('social_publish', {});
  await tick();
  const held = await one('SELECT status, error FROM social_posts WHERE body = "Scheduled post"');
  assert.equal(held.status, 'scheduled');
  assert.match(held.error, /META_PAGE_TOKEN, META_PAGE_ID/);
});

test('with a page token the job publishes through /{page}/feed and records the external id', async () => {
  const { cookie, project } = await signupWithProject();
  await q('UPDATE workspaces SET plan = "internal"'); // SaaS: operator META_* env credentials serve internal workspaces only
  await q('INSERT INTO social_posts (project_id, channel, body, scheduled_at, status) VALUES (?, "facebook", "Hello page", NOW() - INTERVAL 1 MINUTE, "scheduled")', [project.id]);
  config.meta.pageToken = 'tok';
  process.env.META_PAGE_ID = '123456';
  const calls = [];
  publish.deps.http = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body), auth: opts.headers?.Authorization }); return { ok: true, json: async () => ({ id: '123456_789' }) }; };
  const { enqueue } = await import('../src/jobs.js');
  await enqueue('social_publish', {});
  const s = await tick();
  assert.equal(s.done, 1);
  assert.equal(calls.length, 1);
  // SaaS: the page token travels in the Authorization header, never in the URL (keeps it out of logs).
  assert.match(calls[0].url, /\/123456\/feed$/);
  assert.equal(calls[0].auth, 'Bearer tok');
  assert.equal(calls[0].body.message, 'Hello page');
  const row = await one('SELECT status, external_id, published_at FROM social_posts');
  assert.equal(row.status, 'published');
  assert.equal(row.external_id, '123456_789');
  assert.ok(row.published_at);
  // publish-now route enqueues for a specific post
  await q('INSERT INTO social_posts (project_id, channel, body, status) VALUES (?, "facebook", "Draft now", "draft")', [project.id]);
  const d = await one('SELECT id FROM social_posts WHERE body = "Draft now"');
  const res = await browserRequest(app, { method: 'POST', url: `/x/social/posts/${d.id}/publish`, headers: { cookie }, payload: { project: String(project.id) } });
  assert.equal(res.statusCode, 302);
  await tick();
  assert.equal((await one('SELECT status FROM social_posts WHERE id = ?', [d.id])).status, 'published');
  assert.equal(calls.length, 2);
  config.meta.pageToken = '';
  delete process.env.META_PAGE_ID;
  publish.deps.http = undefined;
});

test('tracker / content insights / analytics are needs without tokens; dashboard counts the queue', async () => {
  const { project } = await signupWithProject();
  const ws = await one('SELECT id, plan FROM workspaces WHERE id=?', [project.workspace_id]);
  const user = await one("SELECT id, role FROM users WHERE workspace_id=? AND role='owner'", [ws.id]);
  const ctx = { workspace: ws, project, plan: PLANS.free, input: { date: '30d' },
    req: { query: {}, method: 'GET', auth: { kind: 'session', workspace: ws, user } } };
  const denied = await getTool('social/tracker').handler({ ...ctx, req: { method: 'GET', query: {} } });
  assert.equal(denied.statusCode, 403);
  assert.deepEqual(denied.tables, []);
  for (const slug of ['tracker', 'content-insights', 'analytics']) {
    const vm = await getTool(`social/${slug}`).handler(ctx);
    assert.equal(vm.state, 'needs', slug);
    assert.match(vm.needs.envVar, /META_PAGE_TOKEN/, slug);
    if (slug === 'tracker') assert.match(vm.needs.envVar, /YOUTUBE_API_KEY/);
  }
  await q('INSERT INTO social_posts (project_id, channel, body, status) VALUES (?, "facebook", "x", "draft"), (?, "facebook", "y", "published")', [project.id, project.id]);
  const dash = await getTool('social/dashboard').handler(ctx);
  assert.equal(dash.state, 'ok');
  assert.equal(dash.kpis[1].value, 1);
  assert.equal(dash.kpis[2].value, 1);
});
