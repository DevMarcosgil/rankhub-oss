import { browserRequest } from './helpers.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
const ghl = await import('../src/integrations/ghl-social.js');
const gbp = await import('../src/social/gbp.js');
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { tick, enqueue } = await import('../src/jobs.js');
const publish = await import('../src/jobs/social_publish.js');
const { schedulePost } = await import('../src/social/scheduler.js');
const { prePublishQA } = await import('../src/harvest/qa.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => {
  await resetTables();
  config.ghl.pit = 'pit-secret-123'; config.ghl.locationId = 'LOC1'; config.ghl.locationIdRealty = ''; config.ghl.pitRealty = '';
  gbp.clearCache();
  publish.deps.ghlHttp = undefined; publish.deps.sleep = async () => {};
});

const jsonRes = (status, body) => ({ ok: status < 400, status, json: async () => body });
const recorder = (handler) => {
  const calls = [];
  const http = async (url, opts) => { calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : null }); return handler(url, opts, calls); };
  http.calls = calls;
  return http;
};
const keys = () => ghl.locations().map((l) => l['key']);

test('listAccounts sends the Version header + browser UA and parses google accounts', async () => {
  const http = recorder(() => jsonRes(200, { results: { accounts: [{ id: 'a1', name: 'Acme Roofing', platform: 'google' }, { id: 'a2', name: 'Fb', platform: 'facebook' }] } }));
  const r = await ghl.listAccounts({ http });
  assert.equal(r.accounts.length, 2);
  assert.deepEqual(r.google.map((a) => a.id), ['a1']);
  assert.match(http.calls[0].url, /\/social-media-posting\/LOC1\/accounts$/);
  assert.equal(http.calls[0].headers.Version, '2021-07-28');
  assert.match(http.calls[0].headers['User-Agent'], /Mozilla/);
});

test('zero accounts and odd shapes parse to empty, not a throw', async () => {
  assert.deepEqual((await ghl.listAccounts({ http: recorder(() => jsonRes(200, { results: { accounts: [] } })) })).google, []);
  assert.deepEqual((await ghl.listAccounts({ http: recorder(() => jsonRes(200, {})) })).accounts, []);
});

test('errors carry status and message but never the token', async () => {
  const http = recorder(() => jsonRes(401, { message: 'bad token pit-secret-123' }));
  await assert.rejects(ghl.listAccounts({ http }), (e) => { assert.match(e.message, /GHL 401/); assert.ok(!e.message.includes('pit-secret-123')); return true; });
});

test('createPost builds a STANDARD gmbPostDetails body, requires a post id, refuses EVENT/OFFER', async () => {
  const http = recorder(() => jsonRes(201, { success: true, results: { post: { _id: 'P1', status: 'in_progress' } } }));
  const r = await ghl.createPost({ http, accountIds: ['a1'], summary: 'Spring gutter check', media: ['https://x.com/a.png'], gbp: { ctaType: 'LEARN_MORE', ctaUrl: 'https://acmeroofing.example/' } });
  assert.equal(r.id, 'P1');
  const b = http.calls[0].body;
  assert.equal(http.calls[0].method, 'POST');
  assert.deepEqual(b.gmbPostDetails, { gmbEventType: 'STANDARD', actionType: 'LEARN_MORE', url: 'https://acmeroofing.example/' });
  assert.equal(b.media[0].type, 'image/png');
  assert.equal(b.type, 'post');
  await assert.rejects(ghl.createPost({ http, accountIds: ['a1'], summary: 'x', gbp: { type: 'OFFER', offer: { title: 't', start: '2026-10-01', end: '2026-10-08' } } }), /not sent/);
  await assert.rejects(ghl.createPost({ http, accountIds: ['a1'], summary: 'x', gbp: { ctaType: 'BOOK' } }), /ctaUrl/);
  await assert.rejects(ghl.createPost({ http: recorder(() => jsonRes(200, { success: true })), accountIds: ['a1'], summary: 'x' }), /no post id/);
  await assert.rejects(ghl.createPost({ http, accountIds: [], summary: 'x' }), /accountIds/);
});

test('list, get, delete and polling', async () => {
  const http = recorder((url, opts) => {
    if (url.endsWith('/posts/list')) return jsonRes(200, { results: { posts: [{ _id: 'P1', status: 'published' }] } });
    if (opts.method === 'DELETE') return jsonRes(200, { success: true });
    const n = http.calls.filter((c) => c.method === 'GET').length;
    return jsonRes(200, { results: { post: { _id: 'P1', status: n < 2 ? 'in_progress' : 'published', postUrl: 'https://g.page/p/1' } } });
  });
  assert.equal((await ghl.listPosts({ http }))[0].state, 'published');
  const last = await ghl.pollPost('P1', { http, tries: 4, delayMs: 0, sleep: async () => {} });
  assert.equal(last.state, 'published');
  assert.equal(last.url, 'https://g.page/p/1');
  assert.deepEqual(await ghl.deletePost('P1', { http }), { ok: true });
});

test('gate: phone, promo spam, offer without dates block; missing image only warns', () => {
  const g = (o) => prePublishQA({ channel: 'gbp', profile: 'p:1', mediaUrl: 'https://x.com/a.jpg', ...o }, { siblings: [] });
  assert.ok(g({ text: 'Roof leak? Call 859-555-0142 today for a look.' }).failing.includes('SPL-G1'));
  assert.ok(g({ text: 'ACT NOW!!! Best price on roofs!!!' }).failing.includes('BIBLE:B1.2'));
  assert.ok(g({ text: 'Fall special on gutter cleaning', postType: 'offer', offer: { title: 'Fall', start: '2026-10-01' } }).failing.includes('BIBLE:B1.3'));
  const clean = g({ text: 'Fall is a good time to check flashing around chimneys before the rain.', mediaUrl: '' });
  assert.equal(clean.ok, true);
  assert.ok(clean.warnings.some((w) => w.id === 'BIBLE:B1.5'));
});

test('identical text on another profile is blocked (one voice per profile)', () => {
  const text = 'Fall is a good time to check flashing around chimneys before the rain.';
  const r = prePublishQA({ channel: 'gbp', profile: 'project:2', text, mediaUrl: 'https://x.com/a.jpg' }, { siblings: [{ channel: 'gbp', profile: 'project:1', text }] });
  assert.ok(r.failing.includes('SPL-G2'));
});

test('pickAccount maps by name and never crosses profiles', () => {
  const g = [{ id: 'r', name: 'Acme Property Group', platform: 'google' }, { id: 'c', name: 'Acme Roofing', platform: 'google' }];
  assert.equal(gbp.pickAccount(g, 'crr').id, 'c');
  assert.equal(gbp.pickAccount(g, 'realty').id, 'r');
  assert.equal(gbp.pickAccount([g[0]], 'crr'), null);
  assert.equal(gbp.pickAccount([g[1]], 'realty'), null);
  assert.equal(gbp.profileFor({ name: 'Acme Property Group', domain: 'acmeproperty.example' }), 'realty');
  assert.equal(gbp.profileFor({ name: 'CRR', domain: 'acmeroofing.example' }), 'crr');
});

test('realty location is dormant without env and used when set', () => {
  assert.deepEqual(keys(), ['crr']);
  config.ghl.locationIdRealty = 'LOC2';
  assert.deepEqual(keys(), ['crr', 'realty']);
  assert.equal(ghl.resolveLocation('realty').locationId, 'LOC2');
});

async function signupProject(domain = 'acmeroofing.example') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'g@example.com', password: 'longenough123', name: 'G', workspace: 'G Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain, location_code: '2840' } });
  // SaaS: operator GHL env credentials serve internal workspaces only (customers connect per project).
  await q('UPDATE workspaces SET plan = "internal"');
  return { cookie, project: await one('SELECT p.*, p.workspace_id AS wid FROM projects p') };
}
const TEXT = 'Fall is a good time to check flashing around chimneys before the rain.';

test('zero Google accounts: post held with the click path, nothing published, no create call', async () => {
  const { project } = await signupProject();
  const http = recorder(() => jsonRes(200, { results: { accounts: [] } }));
  publish.deps.ghlHttp = http;
  const r = await schedulePost({ workspaceId: project.workspace_id, projectId: project.id, channel: 'gbp', body: TEXT, mediaUrl: 'https://x.com/a.jpg', scheduledAt: '2020-01-01T00:00' });
  assert.equal(r.ok, true);
  await enqueue('social_publish', {});
  const s = await tick();
  assert.equal(s.done, 1);
  const row = await one('SELECT status, error, external_id FROM social_posts WHERE id = ?', [r.id]);
  assert.equal(row.status, 'scheduled');
  assert.match(row.error, /Connect Google Business Profile/);
  assert.equal(row.external_id, null);
  assert.equal(http.calls.filter((c) => c.method === 'POST').length, 0);
});

test('connected profile: publishes through GHL, polls, records post id and url', async () => {
  const { project } = await signupProject();
  const http = recorder((url, opts) => {
    if (url.endsWith('/accounts')) return jsonRes(200, { results: { accounts: [{ id: 'acc-crr', name: 'Acme Roofing', platform: 'google' }] } });
    if (opts.method === 'POST') return jsonRes(201, { results: { post: { _id: 'GP1', status: 'in_progress' } } });
    return jsonRes(200, { results: { post: { _id: 'GP1', status: 'published', postUrl: 'https://g.page/p/xyz' } } });
  });
  publish.deps.ghlHttp = http;
  const r = await schedulePost({ workspaceId: project.workspace_id, projectId: project.id, channel: 'gbp', body: TEXT, mediaUrl: 'https://x.com/a.jpg', scheduledAt: '2020-01-01T00:00', gbp: { type: 'STANDARD', ctaType: 'LEARN_MORE', ctaUrl: 'https://acmeroofing.example/' } });
  await enqueue('social_publish', {});
  await tick();
  const row = await one('SELECT * FROM social_posts WHERE id = ?', [r.id]);
  assert.equal(row.status, 'published');
  assert.equal(row.external_id, 'GP1');
  assert.equal(row.account_id, 'acc-crr');
  assert.equal(row.post_url, 'https://g.page/p/xyz');
  const post = http.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.body.accountIds, ['acc-crr']);
  assert.equal(post.body.gmbPostDetails.actionType, 'LEARN_MORE');
});

test('GHL create error marks the post failed; a pending post is polled on later ticks', async () => {
  const { project } = await signupProject();
  const acc = { results: { accounts: [{ id: 'acc-crr', name: 'Acme Roofing', platform: 'google' }] } };
  publish.deps.ghlHttp = recorder((url) => (url.endsWith('/accounts') ? jsonRes(200, acc) : jsonRes(422, { message: 'media rejected' })));
  const r = await schedulePost({ workspaceId: project.workspace_id, projectId: project.id, channel: 'gbp', body: TEXT, mediaUrl: 'https://x.com/a.jpg', scheduledAt: '2020-01-01T00:00' });
  await enqueue('social_publish', {}); await tick();
  const bad = await one('SELECT status, error FROM social_posts WHERE id = ?', [r.id]);
  assert.equal(bad.status, 'failed');
  assert.match(bad.error, /422.*media rejected/);
  await q('INSERT INTO social_posts (project_id, channel, body, status, external_id, location_key) VALUES (?, "gbp", "x", "submitted", "GP9", "crr")', [project.id]);
  let state = 'in_progress';
  publish.deps.ghlHttp = recorder(() => jsonRes(200, { results: { post: { _id: 'GP9', status: state, postUrl: state === 'published' ? 'https://g.page/p/9' : undefined } } }));
  await enqueue('social_publish', {}); await tick();
  assert.equal((await one('SELECT status FROM social_posts WHERE external_id = "GP9"')).status, 'submitted');
  state = 'published';
  await enqueue('social_publish', {}); await tick();
  const done = await one('SELECT status, post_url FROM social_posts WHERE external_id = "GP9"');
  assert.equal(done.status, 'published');
  assert.equal(done.post_url, 'https://g.page/p/9');
});

test('gbpStatus states: needs_connect, needs_account, ok, error, not_configured', async () => {
  const project = { name: 'Acme Roofing', domain: 'acmeroofing.example' };
  const mk = (accounts) => recorder(() => jsonRes(200, { results: { accounts } }));
  assert.equal((await gbp.gbpStatus({ project, http: mk([]), refresh: true })).state, 'needs_connect');
  assert.equal((await gbp.gbpStatus({ project, http: mk([{ id: 'r', name: 'Acme Property Group', platform: 'google' }]), refresh: true })).state, 'needs_account');
  const okS = await gbp.gbpStatus({ project, http: mk([{ id: 'c', name: 'Acme Roofing', platform: 'google' }]), refresh: true });
  assert.equal(okS.state, 'ok');
  assert.equal(okS.account.id, 'c');
  assert.equal((await gbp.gbpStatus({ project, http: recorder(() => jsonRes(403, { message: 'no scope' })), refresh: true })).state, 'error');
  config.ghl.pit = '';
  assert.equal((await gbp.gbpStatus({ project, refresh: true })).state, 'not_configured');
});

test('poster page renders the connect card with the exact click path and a Refresh button', async () => {
  const { cookie, project } = await signupProject();
  config.ghl.pit = '';
  const page = await app.inject({ method: 'GET', url: `/social/poster?project=${project.id}`, headers: { cookie } });
  assert.match(page.body, /GHL_PIT/);
  config.ghl.pit = 'pit-secret-123';
  const orig = globalThis.fetch;
  globalThis.fetch = async () => jsonRes(200, { results: { accounts: [] } });
  try {
    const p2 = await app.inject({ method: 'GET', url: `/social/poster?project=${project.id}&gbp_refresh=1`, headers: { cookie } });
    assert.match(p2.body, /Connect Google Business Profile in GoHighLevel/);
    assert.match(p2.body, /Social Planner/);
    assert.match(p2.body, /Google account that manages this business/); // SaaS: no operator email on a customer page
    assert.match(p2.body, />Refresh</);
    assert.ok(!p2.body.includes('pit-secret-123'));
  } finally { globalThis.fetch = orig; }
});
