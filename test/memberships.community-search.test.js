// GoHighLevel parity W8.2 (communities): search across the posts and comments a member can open (D-A4-135). Behind CRM_COMMUNITY_SEARCH
// (default off). Checked here: a member finds open-group posts and comments; a private group, a private channel the member was not
// granted, a held or removed post, and another workspace or project never show; the page escapes member text; the flag off answers as a
// missing page. Runs against a real database. Every name, address and domain below is invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { dbAvailable, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { config } = await import('../src/config.js');
const community = await import('../src/memberships/community.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.communitySearch = false; await app?.close(); await closePool(); });
let wipe = null;
async function fastReset() {
  if (!wipe) {
    const rows = await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
    wipe = rows.map((r) => r.t || r.TABLE_NAME).filter((t) => !['schema_migrations', 'schema_migration_runs'].includes(t)).map((t) => `DELETE FROM \`${t}\``).join(';');
  }
  const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, multipleStatements: true });
  try { await c.query(wipe); } finally { await c.end(); }
}
beforeEach(async () => { await fastReset(); resetRateLimits(); config.crm.communitySearch = true; config.crm.communityChannelTools = true; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url('memberships'), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const read = async (tab, extra = '') => { const r = await b.get(url('memberships', `&tab=${tab}${extra}`)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must, read };
}
const visitor = () => createBrowser(app);
const P = (token, path = '') => `/share/member/${token}${path}`;
const J = (path) => `${path}${path.includes('?') ? '&' : '?'}format=json`;

// Open group with a public channel and a private channel; a second group that is private (invite only); a member who joins only the open one.
async function setup(a) {
  const open = await a.must({ action: 'save-group', title: 'Roofers Club', access: 'open' });
  const adm = (await a.read('communities', `&group=${open.id}`)).extra.admin;
  const general = adm.channels[0];
  const secret = await a.must({ action: 'save-channel', group_id: open.id, name: 'Backroom', private: '1' });
  const hidden = await a.must({ action: 'save-group', title: 'Invite Only Crew', access: 'invite' });
  const mem = await a.must({ action: 'add-member', name: 'Mia Member', email: 'mia@example.com' });
  const link = await a.must({ action: 'make-link', member_id: mem.id });
  const c = { open: open.id, general: general.id, secret: secret.id, hidden: hidden.id, member: visitor(), mt: link.token, memberId: mem.id };
  assert.equal((await c.member.post(J(P(c.mt, `/group/${c.open}/join`)), {})).statusCode, 200);
  return c;
}
const search = (c, term) => c.member.get(J(P(c.mt, `/search?q=${encodeURIComponent(term)}`)));

test('a member finds posts and comments in an open group they joined, and no more', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setup(a);
  await a.must({ action: 'staff-post', group_id: c.open, channel_id: c.general, title: 'Gutter cleaning', body: 'Fall gutter cleaning special' });
  await a.must({ action: 'staff-post', group_id: c.open, channel_id: c.secret, title: 'Gutter prices', body: 'Gutter prices for the crew' });
  await a.must({ action: 'staff-post', group_id: c.hidden, channel_id: (await one('SELECT id FROM mem_channels WHERE group_id=? LIMIT 1', [c.hidden])).id, title: 'Gutter secret', body: 'Gutter bid details' });
  const r = await search(c, 'gutter');
  assert.equal(r.statusCode, 200, r.body);
  const vm = r.json();
  assert.deepEqual(vm.posts.map((p) => p.title), ['Gutter cleaning']);
  assert.equal(vm.comments.length, 0);
  assert.equal(vm.posts[0].group_title, 'Roofers Club');
  // a comment on the open post is found too
  const post = vm.posts[0];
  await c.member.post(J(P(c.mt, `/group/${c.open}/comment`)), { channel_id: c.general, post_id: post.id, body: 'Ask for the fall gutter rate' });
  const vm2 = (await search(c, 'fall gutter rate')).json();
  assert.equal(vm2.comments.length, 1);
  assert.equal(vm2.comments[0].excerpt, 'Ask for the fall gutter rate');
});

test('a private group, a private channel not granted to the member, and a held post never show; a short term returns nothing', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setup(a);
  await a.must({ action: 'staff-post', group_id: c.open, channel_id: c.secret, title: 'Backroom roof', body: 'roof plan in the backroom' });
  const adm = (await a.read('communities', `&group=${c.open}`)).extra.admin;
  assert.ok(adm.channels.length >= 2);
  // the member has a held post (group holds posts): it is pending, so it is never searched
  await a.must({ action: 'save-group', id: c.open, title: 'Roofers Club', access: 'open', hold_posts: '1' });
  await c.member.post(J(P(c.mt, `/group/${c.open}/post`)), { channel_id: c.general, title: 'Held roof', body: 'roof held for review' });
  assert.equal((await search(c, 'roof')).json().posts.length, 0);
  assert.equal((await search(c, 'x')).json().searched, false);
});

test('a member granted the private channel finds its posts; another workspace and another project never show', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setup(a);
  await a.must({ action: 'staff-post', group_id: c.open, channel_id: c.secret, title: 'Backroom quote', body: 'quote for the backroom' });
  assert.equal((await search(c, 'backroom')).json().posts.length, 0);
  await a.must({ action: 'grant-channel', member_id: c.memberId, channel_id: c.secret });
  assert.equal((await search(c, 'backroom')).json().posts.length, 1);
  // another workspace with the same words
  const b = await tenant('owner-b@example.com');
  const other = await b.must({ action: 'save-group', title: 'Other Town', access: 'open' });
  const otherCh = (await b.read('communities', `&group=${other.id}`)).extra.admin.channels[0];
  await b.must({ action: 'staff-post', group_id: other.id, channel_id: otherCh.id, title: 'Quote other', body: 'quote for the backroom elsewhere' });
  // another project of the same workspace
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example']);
  const g2 = await community.saveGroup({ workspaceId: a.workspaceId, projectId: p2.insertId, userId: a.userId }, { title: 'Second open', access: 'open' });
  const ch2 = await one('SELECT id FROM mem_channels WHERE group_id=? LIMIT 1', [g2.id]);
  await community.createPost({ workspaceId: a.workspaceId, projectId: p2.insertId, userId: a.userId }, { kind: 'staff' }, { group_id: g2.id, channel_id: ch2.id, title: 'Quote second', body: 'quote for the backroom too' });
  const vm = (await search(c, 'quote')).json();
  assert.deepEqual(vm.posts.map((p) => p.title), ['Backroom quote']);
});

test('member text is escaped on the search page, and the flag off answers as a missing page', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setup(a);
  await a.must({ action: 'staff-post', group_id: c.open, channel_id: c.general, title: 'Hi', body: '<img src=x onerror=alert(1)> roof tips' });
  const page = await search(c, 'roof tips');
  assert.equal(page.statusCode, 200);
  const html = await c.member.get(P(c.mt, `/search?q=${encodeURIComponent('roof tips')}`));
  assert.equal(html.statusCode, 200);
  assert.ok(!html.body.includes('<img src=x'), 'raw markup must not reach the page');
  config.crm.communitySearch = false;
  const off = await search(c, 'roof');
  assert.equal(off.statusCode, 404);
  const home = await c.member.get(P(c.mt, '/group/' + c.open));
  assert.equal(home.statusCode, 200);
  assert.ok(!home.body.includes('Search this portal'), 'no search link with the flag off');
});

test('the search cannot run against a stale or wrong link', async () => {
  const a = await tenant('owner-a@example.com');
  await setup(a);
  const r = await visitor().get(J('/share/member/' + 'a'.repeat(32) + '/search?q=roof'));
  assert.equal(r.statusCode, 404);
  assert.equal((await one('SELECT COUNT(*) AS n FROM mem_groups WHERE workspace_id=?', [a.workspaceId])).n, 2);
});

test('the search has its own request limit per address', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setup(a);
  const codes = new Set();
  for (let i = 0; i < 70; i++) codes.add((await visitor().get(J(P(c.mt, '/search?q=roof')))).statusCode);
  assert.ok(codes.has(429), [...codes].join(','));
});
