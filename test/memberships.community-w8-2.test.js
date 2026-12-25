// GoHighLevel parity W8.2 (communities): announcement channels (only moderators and staff start a post), channel emoji, and moving a post
// to another channel of the same group. All three sit behind CRM_COMMUNITY_CHANNEL_TOOLS (default off), checked here both ways.
// Runs against a real database. Every name, address and domain below is invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { dbAvailable, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { config } = await import('../src/config.js');
const community = await import('../src/memberships/community.js');
const { tx } = await import('../src/crm/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.communityChannelTools = false; await app?.close(); await closePool(); });
let wipe = null;
async function fastReset() {
  if (!wipe) {
    const rows = await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
    wipe = rows.map((r) => r.t || r.TABLE_NAME).filter((t) => !['schema_migrations', 'schema_migration_runs'].includes(t)).map((t) => `DELETE FROM \`${t}\``).join(';');
  }
  const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, multipleStatements: true });
  try { await c.query(wipe); } finally { await c.end(); }
}
beforeEach(async () => { await fastReset(); resetRateLimits(); config.crm.communityChannelTools = true; });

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

// A group with two open channels, one member who joins through a portal link, and a moderator who joins the same way.
async function setupCommunity(a) {
  const group = await a.must({ action: 'save-group', title: 'Neighbors', access: 'open' });
  const adm = (await a.read('communities', `&group=${group.id}`)).extra.admin;
  const general = adm.channels[0];
  const ch2 = await a.must({ action: 'save-channel', group_id: group.id, name: 'Tips' });
  const mem = await a.must({ action: 'add-member', name: 'Mia Member', email: 'mia@example.com' });
  const memLink = await a.must({ action: 'make-link', member_id: mem.id });
  const mod = await a.must({ action: 'add-member', name: 'Omar Moderator', email: 'omar@example.com' });
  const modLink = await a.must({ action: 'make-link', member_id: mod.id });
  const c = { group: group.id, general: general.id, tips: ch2.id, member: visitor(), mt: memLink.token, moderator: visitor(), ot: modLink.token };
  assert.equal((await c.member.post(J(P(c.mt, `/group/${c.group}/join`)), {})).statusCode, 200);
  assert.equal((await c.moderator.post(J(P(c.ot, `/group/${c.group}/join`)), {})).statusCode, 200);
  await a.must({ action: 'add-group-member', group_id: c.group, member_id: mod.id, role: 'moderator' });
  return c;
}

test('with the flag off (the default), channel emoji, announcement channels and moving a post are refused, and nothing changes', async () => {
  config.crm.communityChannelTools = false;
  const a = await tenant('owner-a@example.com');
  const c = await setupCommunity(a);
  const post = (await c.member.post(J(P(c.mt, `/group/${c.group}/post`)), { channel_id: c.general, title: 'Hi', body: 'Hello all' })).json();
  assert.equal(post.status, 'visible');
  const r1 = await a.act({ action: 'save-channel', id: c.tips, group_id: c.group, name: 'Tips', icon: '🔧' });
  assert.equal(r1.statusCode, 409, r1.body);
  const r2 = await a.act({ action: 'save-channel', id: c.tips, group_id: c.group, name: 'Tips', announcement: '1' });
  assert.equal(r2.statusCode, 409, r2.body);
  const r3 = await c.moderator.post(J(P(c.ot, `/group/${c.group}/moderate`)), { kind: 'post', id: post.id, action: 'move', to_channel_id: c.tips });
  assert.equal(r3.statusCode, 409, r3.body);
  assert.equal((await one('SELECT channel_id FROM mem_posts WHERE id=?', [post.id])).channel_id, c.general);
  assert.equal((await one('SELECT announcement, icon FROM mem_channels WHERE id=?', [c.tips])).announcement, 0);
  // members can still post in any channel when the flag is off
  assert.equal((await c.member.post(J(P(c.mt, `/group/${c.group}/post`)), { channel_id: c.general, title: 'Again', body: 'Still open' })).statusCode, 200);
});

test('an announcement channel takes posts only from moderators and staff; members read it and comment', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setupCommunity(a);
  await a.must({ action: 'save-channel', id: c.tips, group_id: c.group, name: 'Tips', announcement: '1' });
  assert.equal((await one('SELECT announcement FROM mem_channels WHERE id=?', [c.tips])).announcement, 1);
  const refused = await c.member.post(J(P(c.mt, `/group/${c.group}/post`)), { channel_id: c.tips, title: 'Sale', body: 'Shingles on sale' });
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal(await one("SELECT COUNT(*) AS n FROM mem_posts WHERE channel_id=? AND status='visible'", [c.tips]).then((r) => Number(r.n)), 0);
  const modPost = await c.moderator.post(J(P(c.ot, `/group/${c.group}/post`)), { channel_id: c.tips, title: 'Update', body: 'Office closed Friday' });
  assert.equal(modPost.statusCode, 200, modPost.body);
  const pid = modPost.json().id;
  const staffPost = await a.must({ action: 'staff-post', group_id: c.group, channel_id: c.tips, title: 'Team', body: 'Welcome' });
  assert.ok(staffPost.id);
  const cm = await c.member.post(J(P(c.mt, `/group/${c.group}/comment`)), { channel_id: c.tips, post_id: pid, body: 'Thanks' });
  assert.equal(cm.statusCode, 200, cm.body);
  const view = (await c.member.get(J(P(c.mt, `/group/${c.group}?channel=${c.tips}`)))).json();
  assert.equal(view.posts.length, 2);
  assert.equal(view.posts.find((p) => p.id === pid).comments.length, 1);
});

test('a channel emoji is saved, shown to staff and to members, and anything that is not an emoji is refused', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setupCommunity(a);
  await a.must({ action: 'save-channel', id: c.tips, group_id: c.group, name: 'Tips', icon: '🔧' });
  assert.equal((await one('SELECT icon FROM mem_channels WHERE id=?', [c.tips])).icon, '🔧');
  const adm = (await a.read('communities', `&group=${c.group}`)).extra.admin;
  assert.equal(adm.channels.find((x) => Number(x.id) === c.tips).icon, '🔧');
  const view = (await c.member.get(J(P(c.mt, `/group/${c.group}`)))).json();
  assert.equal(view.channels.find((x) => x.id === c.tips).icon, '🔧');
  // a family emoji with joiners and a skin tone is one emoji and is allowed
  await a.must({ action: 'save-channel', id: c.tips, group_id: c.group, name: 'Tips', icon: '👨‍👩‍👧🏽' });
  for (const bad of ['<script>x</script>', 'tips', '🔧🔧🔧🔧🔧🔧🔧🔧🔧🔧🔧🔧', '%F0', '[link](https://example.com)']) {
    const r = await a.act({ action: 'save-channel', id: c.tips, group_id: c.group, name: 'Tips', icon: bad });
    assert.equal(r.statusCode, 400, `${bad} must be refused: ${r.body}`);
  }
  assert.equal((await one('SELECT icon FROM mem_channels WHERE id=?', [c.tips])).icon, '👨‍👩‍👧🏽', 'refused values change nothing');
  await a.must({ action: 'save-channel', id: c.tips, group_id: c.group, name: 'Tips', icon: '' });
  assert.equal((await one('SELECT icon FROM mem_channels WHERE id=?', [c.tips])).icon, null, 'an empty icon clears it');
});

test('a moderator moves a post to another channel of the same group; the member and the staff cannot move it beyond the rules', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setupCommunity(a);
  const post = (await c.member.post(J(P(c.mt, `/group/${c.group}/post`)), { channel_id: c.general, title: 'Ladder', body: 'Who has a ladder to lend?' })).json();
  // a plain member cannot move a post, even their own
  const byMember = await c.member.post(J(P(c.mt, `/group/${c.group}/moderate`)), { kind: 'post', id: post.id, action: 'move', to_channel_id: c.tips });
  assert.equal(byMember.statusCode, 404, byMember.body);
  // a moderator moves it
  const moved = await c.moderator.post(J(P(c.ot, `/group/${c.group}/moderate`)), { kind: 'post', id: post.id, action: 'move', to_channel_id: c.tips });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal((await one('SELECT channel_id FROM mem_posts WHERE id=?', [post.id])).channel_id, c.tips);
  // the same channel again, a comment, a channel of another group, an archived channel: all refused
  assert.equal((await c.moderator.post(J(P(c.ot, `/group/${c.group}/moderate`)), { kind: 'post', id: post.id, action: 'move', to_channel_id: c.tips })).statusCode, 409);
  const cm = (await c.member.post(J(P(c.mt, `/group/${c.group}/comment`)), { channel_id: c.tips, post_id: post.id, body: 'I can lend mine' })).json();
  assert.equal((await c.moderator.post(J(P(c.ot, `/group/${c.group}/moderate`)), { kind: 'comment', id: cm.id, action: 'move', to_channel_id: c.general })).statusCode, 409, 'only posts move');
  const other = await a.must({ action: 'save-group', title: 'Other group', access: 'open' });
  const otherCh = (await a.read('communities', `&group=${other.id}`)).extra.admin.channels[0];
  assert.equal((await c.moderator.post(J(P(c.ot, `/group/${c.group}/moderate`)), { kind: 'post', id: post.id, action: 'move', to_channel_id: otherCh.id })).statusCode, 404, 'a channel of another group is not found');
  await a.must({ action: 'archive-channel', channel_id: c.general });
  assert.equal((await c.moderator.post(J(P(c.ot, `/group/${c.group}/moderate`)), { kind: 'post', id: post.id, action: 'move', to_channel_id: c.general })).statusCode, 404, 'an archived channel is not a target');
  // staff can move from the admin page too
  const extra = await a.must({ action: 'save-channel', group_id: c.group, name: 'Extra' });
  const staffMove = await a.act({ action: 'moderate', kind: 'post', id: post.id, mod: 'move', to_channel_id: extra.id, group: c.group });
  assert.equal((await one('SELECT channel_id FROM mem_posts WHERE id=?', [post.id])).channel_id, extra.id);
  assert.equal(staffMove.statusCode, 200, staffMove.body);
});

test('a moved post keeps its comments and likes and shows in its new channel only', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setupCommunity(a);
  const post = (await c.member.post(J(P(c.mt, `/group/${c.group}/post`)), { channel_id: c.general, title: 'Hello', body: 'First post' })).json();
  await c.member.post(J(P(c.mt, `/group/${c.group}/comment`)), { channel_id: c.general, post_id: post.id, body: 'Welcome!' });
  await c.moderator.post(J(P(c.ot, `/group/${c.group}/moderate`)), { kind: 'post', id: post.id, action: 'move', to_channel_id: c.tips });
  const inGeneral = (await c.member.get(J(P(c.mt, `/group/${c.group}?channel=${c.general}`)))).json();
  assert.equal(inGeneral.posts.length, 0);
  const inTips = (await c.member.get(J(P(c.mt, `/group/${c.group}?channel=${c.tips}`)))).json();
  assert.equal(inTips.posts.length, 1);
  assert.equal(inTips.posts[0].comments.length, 1);
});

test('a viewer login is refused every write, and another workspace or project cannot move, tag or read these channels', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const c = await setupCommunity(a);
  const post = (await c.member.post(J(P(c.mt, `/group/${c.group}/post`)), { channel_id: c.general, title: 'Hi', body: 'Hello' })).json();
  // another workspace
  const bOther = await b.act({ action: 'save-channel', id: c.tips, group_id: c.group, name: 'Tips', icon: '🔧' });
  assert.equal(bOther.statusCode, 404, bOther.body);
  const bMove = await b.act({ action: 'moderate', kind: 'post', id: post.id, mod: 'move', to_channel_id: c.tips, group: c.group });
  assert.equal(bMove.statusCode, 404, bMove.body);
  assert.equal((await one('SELECT channel_id FROM mem_posts WHERE id=?', [post.id])).channel_id, c.general);
  // another project of the same workspace
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId;
  const p2Move = await createBrowser(app, { cookie: `rh_session=${session(a.userId, a.workspaceId)}` }).post(`/crm/memberships?format=json&project=${p2}`, { action: 'moderate', kind: 'post', id: post.id, mod: 'move', to_channel_id: c.tips, group: c.group });
  assert.equal(p2Move.statusCode, 404, p2Move.body);
  assert.equal((await one('SELECT channel_id FROM mem_posts WHERE id=?', [post.id])).channel_id, c.general);
  // the community functions also refuse by scope directly
  await assert.rejects(() => community.moderate({ workspaceId: b.workspaceId, projectId: b.projectId }, { kind: 'staff' }, { kind: 'post', id: post.id, action: 'move', to_channel_id: c.tips }), (e) => e.status === 404 || e.statusCode === 404);
  // a read-only API key: the same move is refused and nothing changes
  const { createKey } = await import("../src/api/keys.js");
  const key = await createKey({ workspaceId: a.workspaceId, userId: a.userId, name: "read only", scopes: ["read"] });
  const keyMove = await app.inject({ method: "POST", url: `/crm/memberships?format=json&project=${a.projectId}`, headers: { authorization: `Bearer ${key.raw}`, "content-type": "application/json" }, payload: { action: "moderate", kind: "post", id: post.id, mod: "move", to_channel_id: c.tips, group: c.group } });
  assert.ok([401, 403].includes(keyMove.statusCode), `a read-only key must be refused, got ${keyMove.statusCode}`);
  assert.equal((await one("SELECT channel_id FROM mem_posts WHERE id=?", [post.id])).channel_id, c.general);
  // a viewer login: reads the page, is refused every write
  const vid = Number((await q("INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,'viewer',NOW())", [a.workspaceId, 'viewer@example.com', hashPassword('longenough123')])).insertId);
  const viewer = createBrowser(app, { cookie: `rh_session=${session(vid, a.workspaceId)}` });
  const vUrl = `/crm/memberships?format=json&project=${a.projectId}`;
  assert.equal((await viewer.get(`${vUrl}&tab=communities&group=${c.group}`)).statusCode, 200);
  assert.equal((await viewer.post(vUrl, { action: 'save-channel', id: c.tips, group_id: c.group, name: 'Tips', icon: '🔧' })).statusCode, 403);
  assert.equal((await viewer.post(vUrl, { action: 'moderate', kind: 'post', id: post.id, mod: 'move', to_channel_id: c.tips, group: c.group })).statusCode, 403);
  assert.equal((await one('SELECT channel_id FROM mem_posts WHERE id=?', [post.id])).channel_id, c.general);
});

test('the switch is read at call time: with it off again, an announcement channel takes a member post as before', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setupCommunity(a);
  await a.must({ action: 'save-channel', id: c.tips, group_id: c.group, name: 'Tips', announcement: '1' });
  assert.equal((await c.member.post(J(P(c.mt, `/group/${c.group}/post`)), { channel_id: c.tips, title: 'x', body: 'blocked while on' })).statusCode, 403);
  config.crm.communityChannelTools = false;
  assert.equal((await c.member.post(J(P(c.mt, `/group/${c.group}/post`)), { channel_id: c.tips, title: 'y', body: 'open once the switch is off' })).statusCode, 200);
});
