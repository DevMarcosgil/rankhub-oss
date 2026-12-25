// GHL parity wave 8, W8.3 (communities): community analytics (D-A4-122) and the Skool CSV import (D-A4-121), against a real database.
// Both are behind config flags that default off (CRM_COMMUNITY_ANALYTICS, CRM_COMMUNITY_IMPORT). Covers: the totals, the inactive list,
// the window, the hours, the CSV tables; the import preview (writes nothing), apply, re-run safety, no points, no sends; viewer refusal;
// flags off; tenant and project isolation. Every name and address below is invented (example.com).
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { dbAvailable, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { config } = await import('../src/config.js');
const members = await import('../src/memberships/members.js');
const community = await import('../src/memberships/community.js');
const analytics = await import('../src/memberships/community-analytics.js');

let app;
const flags = { analytics: config.crm.communityAnalytics, importing: config.crm.communityImport };
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.communityAnalytics = flags.analytics; config.crm.communityImport = flags.importing; await app?.close(); await closePool(); });
afterEach(() => { config.crm.communityAnalytics = flags.analytics; config.crm.communityImport = flags.importing; });

// One round trip: the same wipe the other membership tests use.
let wipe = null;
async function fastReset() {
  if (!wipe) {
    const rows = await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
    wipe = rows.map((r) => r.t || r.TABLE_NAME).filter((t) => !['schema_migrations', 'schema_migration_runs'].includes(t)).map((t) => `DELETE FROM \`${t}\``).join(';');
  }
  const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, multipleStatements: true });
  try { await c.query(wipe); } finally { await c.end(); }
}
beforeEach(async () => { await fastReset(); resetRateLimits(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const scope = { workspaceId, projectId, userId };
  const url = (extra = '', fmt = 'format=json') => `/crm/memberships?${fmt}&project=${projectId}${extra}`;
  return { workspaceId, userId, projectId, scope, b, url };
}
// A workspace user with a given role (the same insert the deal-record tests use).
async function login(t, role) {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [t.workspaceId, `w83-${role}-${seq}@example.com`, `Person ${role} ${seq}`, hashPassword('longenough123'), role])).insertId);
  return createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` });
}
const day = (n) => new Date(Date.now() - n * 86400000);

// A community with four members and a little history:
//   Ana posts; Quinn comments on it and likes it (both active in the window); Quiet posted 40 days ago (inactive in 30, active in 90);
//   Lurker has never posted, commented or liked.
async function seedCommunity(t) {
  const g = await community.saveGroup(t.scope, { title: 'Roof talk', access: 'open' });
  const groupId = Number(g.id);
  const general = (await community.readGroupAdmin(t.scope, groupId)).channels[0];
  const ana = await members.addMember(t.scope, { email: 'ana@example.com', name: 'Ana Active' });
  const quinn = await members.addMember(t.scope, { email: 'quinn@example.com', name: 'Quinn Liker' });
  const quiet = await members.addMember(t.scope, { email: 'quiet@example.com', name: 'Quiet Older' });
  const lurker = await members.addMember(t.scope, { email: 'lurker@example.com', name: 'Lurker Silent' });
  for (const m of [ana, quinn, quiet, lurker]) await community.addMemberToGroup(t.scope, { group_id: groupId, member_id: m.id });
  const post = await community.createPost(t.scope, { kind: 'member', member: ana }, { group_id: groupId, channel_id: general.id, body: 'Ana says hello' });
  await community.createComment(t.scope, { kind: 'member', member: quinn }, { post_id: post.id, body: 'Quinn replies' });
  await community.toggleLike(t.scope, quinn, { kind: 'post', id: post.id });
  const old = await community.createPost(t.scope, { kind: 'member', member: quiet }, { group_id: groupId, channel_id: general.id, body: 'Quiet, a long time ago' });
  await q('UPDATE mem_posts SET created_at=? WHERE id=?', [day(40), old.id]);
  return { groupId, general, ana, quinn, quiet, lurker, post };
}

test('analytics: totals, the inactive members, the window, the hours and engagement are counted from the community', async () => {
  config.crm.communityAnalytics = true;
  const t = await tenant('w83-analytics@example.com');
  const s = await seedCommunity(t);
  const r = await t.b.get(t.url(`&tab=communities&group=${s.groupId}`));
  assert.equal(r.statusCode, 200, r.body);
  const a = r.json().extra.analytics;
  assert.equal(a.window_days, 30);
  assert.equal(a.totals.members, 4);
  assert.equal(a.totals.active_in_window, 2, 'Ana and Quinn are active; Quiet is outside 30 days; Lurker never was');
  assert.equal(a.totals.posts, 1);
  assert.equal(a.totals.comments, 1);
  assert.equal(a.totals.likes, 1);
  assert.deepEqual(a.inactive.map((m) => m.name).sort(), ['Lurker Silent', 'Quiet Older']);
  const quiet = a.inactive.find((m) => m.name === 'Quiet Older');
  assert.ok(quiet.last_active_at, 'Quiet has a last activity from 40 days ago');
  assert.equal(a.inactive.find((m) => m.name === 'Lurker Silent').last_active_at, null);
  assert.equal(a.engagement.per_post, 2, 'one like and one comment on the one visible post');
  assert.equal(a.peak_hours.length, 24);
  assert.equal(a.peak_hours.reduce((n, h) => n + h.count, 0), 2, 'the post and the comment, bucketed by hour');
  assert.match(a.traffic.note, /not counted/);
  // A longer window reaches Quiet's old post: Quiet becomes active, the post count grows.
  const wide = (await t.b.get(t.url(`&tab=communities&group=${s.groupId}&days=90`))).json().extra.analytics;
  assert.equal(wide.window_days, 90);
  assert.equal(wide.totals.posts, 2);
  assert.equal(wide.totals.active_in_window, 3);
  // A window that is not offered falls back to 30.
  assert.equal((await t.b.get(t.url(`&tab=communities&group=${s.groupId}&days=12`))).json().extra.analytics.window_days, 30);
});

test('analytics: the CSV tables for inactive members and hours download from the communities tab', async () => {
  config.crm.communityAnalytics = true;
  const t = await tenant('w83-csv@example.com');
  const s = await seedCommunity(t);
  const inactive = await t.b.get(t.url(`&tab=communities&group=${s.groupId}&table=0`, 'format=csv'));
  assert.equal(inactive.statusCode, 200, inactive.body);
  assert.match(inactive.body, /Member,Joined,Last active/);
  assert.match(inactive.body, /Lurker Silent/);
  assert.match(inactive.body, /Quiet Older/);
  assert.doesNotMatch(inactive.body, /Ana Active/);
  const hours = await t.b.get(t.url(`&tab=communities&group=${s.groupId}&table=1`, 'format=csv'));
  assert.equal(hours.statusCode, 200, hours.body);
  assert.match(hours.body, /Posts and comments/);
  assert.equal((await t.b.get(t.url(`&tab=communities&group=${s.groupId}&table=9`, 'format=csv'))).statusCode, 404);
});

test('analytics: the page shows the section with the flag on and not at all with it off; the flag off also blocks the CSV', async () => {
  const t = await tenant('w83-flag@example.com');
  const s = await seedCommunity(t);
  config.crm.communityAnalytics = false;
  const off = await t.b.get(`/crm/memberships?project=${t.projectId}&tab=communities`);
  assert.equal(off.statusCode, 200, off.body);
  assert.doesNotMatch(off.body, /Community analytics/);
  assert.equal((await t.b.get(t.url(`&tab=communities&group=${s.groupId}&table=0`, 'format=csv'))).statusCode, 404);
  config.crm.communityAnalytics = true;
  const on = await t.b.get(`/crm/memberships?project=${t.projectId}&tab=communities&group=${s.groupId}`);
  assert.equal(on.statusCode, 200, on.body);
  assert.match(on.body, /Community analytics/);
  assert.match(on.body, /Download inactive members/);
});

test('analytics: another workspace or another project cannot read a community\'s analytics', async () => {
  config.crm.communityAnalytics = true;
  const a = await tenant('w83-iso-a@example.com');
  const s = await seedCommunity(a);
  const b = await tenant('w83-iso-b@example.com');
  // Workspace B asks for A's group, through its own project.
  const cross = await b.b.get(b.url(`&tab=communities&group=${s.groupId}`));
  assert.equal(cross.json().extra.analytics, undefined, 'no analytics for a group of another workspace');
  assert.doesNotMatch(cross.body, /Lurker Silent/);
  // B's own community view counts nothing of A's.
  const own = (await b.b.get(b.url('&tab=communities'))).json().extra.analytics;
  assert.equal(own.totals.members, 0);
  assert.deepEqual(own.inactive, []);
  // A second project of the same workspace cannot read A's first project's group.
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId);
  const sibling = await a.b.get(`/crm/memberships?format=json&project=${p2}&tab=communities&group=${s.groupId}`);
  assert.equal(sibling.json().extra.analytics, undefined, 'no analytics for a group of another project');
  assert.doesNotMatch(sibling.body, /Lurker Silent/);
});

// ---------- the Skool CSV import ----------
const MEMBERS_CSV = 'email,name\nana@example.com,Ana Active\nquinn@example.com,Quinn Liker\nnot-an-email,Broken Row\n';
const POSTS_CSV = 'author_email,title,body,created_at\n'
  + 'ana@example.com,Welcome,"First post, with a comma",2026-08-01T09:00:00Z\n'
  + 'quinn@example.com,,Second post,\n'
  + 'ghost@example.com,,Nobody\'s post,\n';

async function groupWithChannel(t, title = 'Skool import') {
  const g = await community.saveGroup(t.scope, { title, access: 'open' });
  return Number(g.id);
}
const countMembers = async (t) => Number((await one('SELECT COUNT(*) AS n FROM mem_members WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).n);

test('import: the preview writes nothing and lists the refused rows by line; apply adds members, joins and posts with no points', async () => {
  config.crm.communityImport = true;
  const t = await tenant('w83-import@example.com');
  const groupId = await groupWithChannel(t);
  const preview = await t.b.post(t.url(), { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: MEMBERS_CSV, posts_csv: POSTS_CSV });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(await countMembers(t), 0, 'a preview writes nothing');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM mem_posts WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).n), 0);
  const pv = preview.json().result.preview;
  assert.equal(pv.members.valid, 2);
  assert.deepEqual(pv.members.refused.map((r) => r.line), [4]);
  assert.equal(pv.posts.valid, 2, 'Ana and Quinn are in the members file; ghost is not a member anywhere');
  assert.deepEqual(pv.posts.refused.map((r) => r.line), [4]);

  const applied = await t.b.post(t.url(), { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: MEMBERS_CSV, posts_csv: POSTS_CSV, apply: '1' });
  assert.equal(applied.statusCode, 200, applied.body);
  const res = applied.json().result;
  assert.equal(res.mode, 'applied');
  assert.equal(res.members_added, 2);
  assert.equal(res.members_existing, 0);
  assert.equal(res.joined, 2);
  assert.equal(res.posts_added, 2);
  assert.equal(res.posts_skipped, 0);
  assert.equal(res.refused.length, 2, 'the broken member row and the unknown author');
  assert.equal(await countMembers(t), 2);
  const posts = await q('SELECT p.body, p.title, p.imported_from, p.created_at, p.status, m.email FROM mem_posts p JOIN mem_members m ON m.id=p.member_id AND m.workspace_id=p.workspace_id AND m.project_id=p.project_id WHERE p.workspace_id=? AND p.project_id=? ORDER BY p.id', [t.workspaceId, t.projectId]);
  assert.equal(posts.length, 2);
  assert.ok(posts.every((p) => p.imported_from === 'skool-csv' && p.status === 'visible'));
  assert.equal(posts[0].body, 'First post, with a comma');
  assert.equal(new Date(posts[0].created_at).toISOString(), '2026-08-01T09:00:00.000Z', 'the given time is kept');
  assert.equal(posts[0].title, 'Welcome');
  const anaPoints = await one('SELECT gm.points FROM mem_group_members gm JOIN mem_members m ON m.id=gm.member_id AND m.workspace_id=gm.workspace_id AND m.project_id=gm.project_id WHERE gm.group_id=? AND gm.workspace_id=? AND gm.project_id=? AND m.email=?', [groupId, t.workspaceId, t.projectId, 'ana@example.com']);
  assert.equal(Number(anaPoints.points), 0, 'imported posts earn no points');
  const contactSource = await one('SELECT source FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=?', [t.workspaceId, t.projectId, 'ana@example.com']);
  assert.equal(contactSource.source, 'membership', 'the member is made from a CRM contact, as addMember does');
});

test('import: running the same import again is safe: members are reused and posts are skipped', async () => {
  config.crm.communityImport = true;
  const t = await tenant('w83-rerun@example.com');
  const groupId = await groupWithChannel(t);
  const body = { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: MEMBERS_CSV, posts_csv: POSTS_CSV, apply: '1' };
  await t.b.post(t.url(), body);
  const again = (await t.b.post(t.url(), body)).json().result;
  assert.equal(again.members_added, 0);
  assert.equal(again.members_existing, 2);
  assert.equal(again.joined, 0);
  assert.equal(again.posts_added, 0);
  assert.equal(again.posts_skipped, 2);
  assert.equal(await countMembers(t), 2);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM mem_posts WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).n), 2);
});

test('import: off by default; a viewer is refused; a bad file is refused with nothing written', async () => {
  const t = await tenant('w83-gate@example.com');
  const groupId = await groupWithChannel(t);
  config.crm.communityImport = false;
  const off = await t.b.post(t.url(), { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: MEMBERS_CSV, apply: '1' });
  assert.equal(off.statusCode, 403);
  assert.match(off.json().error || off.body, /not turned on/);
  assert.equal(await countMembers(t), 0);

  config.crm.communityImport = true;
  const viewer = await login(t, 'viewer');
  const denied = await viewer.post(t.url(), { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: MEMBERS_CSV, apply: '1' });
  assert.ok(denied.statusCode >= 400 && denied.statusCode < 500, `viewer refused, got ${denied.statusCode}`);
  assert.equal(await countMembers(t), 0, 'a viewer writes nothing');

  const noEmail = await t.b.post(t.url(), { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: 'name\nAna\n', apply: '1' });
  assert.equal(noEmail.statusCode, 400);
  assert.match(noEmail.json().error || noEmail.body, /email column/);
  assert.equal(await countMembers(t), 0);
});

test('import: another workspace cannot import into this workspace\'s community, and the page shows the form only with the flag on', async () => {
  config.crm.communityImport = true;
  const a = await tenant('w83-imp-a@example.com');
  const groupId = await groupWithChannel(a);
  const b = await tenant('w83-imp-b@example.com');
  const cross = await b.b.post(b.url(), { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: MEMBERS_CSV, apply: '1' });
  assert.equal(cross.statusCode, 404);
  assert.equal(await countMembers(a), 0);
  assert.equal(await countMembers(b), 0);

  const withForm = await a.b.get(`/crm/memberships?project=${a.projectId}&tab=communities`);
  assert.match(withForm.body, /Import from Skool/);
  config.crm.communityImport = false;
  const noForm = await a.b.get(`/crm/memberships?project=${a.projectId}&tab=communities`);
  assert.doesNotMatch(noForm.body, /Import from Skool/);
});

test('API: a read-only key cannot run the import through the tool route; a key of another workspace reaches nothing', async () => {
  config.crm.communityImport = true;
  const email = 'w83-api-ro@example.com';
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: 'Read Only Owner', workspace: 'API read co' });
  await browser.post('/projects/new', { domain: 'api-readonly.example', name: 'API', location_code: '2840' });
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  const mint = await browser.post('/settings/api-keys', { name: 'reader', scopes: ['read'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'a read key was minted');
  const H = { authorization: `Bearer ${key}` };
  const scope = { workspaceId: user.workspace_id, projectId: Number(project.id), userId: user.id };
  const g = await community.saveGroup(scope, { title: 'API group', access: 'open' });
  const denied = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/memberships', headers: H,
    payload: { project: String(project.id), run: true, confirm: true, action: 'import-community', params: { group_id: g.id, members_csv: MEMBERS_CSV, apply: '1' } } });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM mem_members WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n), 0, 'nothing was written');
});

// ---------- review fixes (security review of PR #445) ----------
const store = await import('../src/crm/store.js');
const wfUrl = (t) => `/crm/workflows?format=json&project=${t.projectId}`;
const count = async (sql, p) => Number((await one(sql, p)).n);
const contactNamed = (t, name, email) => store.tx((db) => store.createContact(db, t.scope, { name, email }));
// A published workflow with one step (a task), so any run would leave a run row.
async function publishSendOn(t, name, trigger) {
  const made = await t.b.post(wfUrl(t), { action: 'create-workflow', name });
  assert.equal(made.statusCode, 200, made.body);
  const id = made.json().result.id;
  const saved = await t.b.post(wfUrl(t), { action: 'save-json', workflow_id: id, revision: 1, definition: JSON.stringify({ trigger: { type: trigger, filters: {} }, steps: [{ id: 't', type: 'add_task', config: { title: 'Follow up' } }] }) });
  assert.equal(saved.statusCode, 200, saved.body);
  const pub = await t.b.post(wfUrl(t), { action: 'publish', workflow_id: id });
  assert.equal(pub.statusCode, 200, pub.body);
  return id;
}

test('import: a published workflow on contact_created or group_access_granted starts nothing for the imported people, and sends nothing', async () => {
  config.crm.communityImport = true;
  const t = await tenant('w83-automation@example.com');
  const groupId = await groupWithChannel(t, 'Automation check');
  await publishSendOn(t, 'on contact made', 'contact_created');
  await publishSendOn(t, 'on access granted', 'group_access_granted');
  const body = { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: MEMBERS_CSV, posts_csv: POSTS_CSV, apply: '1' };
  const applied = await t.b.post(t.url(), body);
  assert.equal(applied.statusCode, 200, applied.body);
  assert.equal(applied.json().result.members_added, 2, 'the people were really imported');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_workflow_events WHERE workspace_id=?', [t.workspaceId]), 0, 'no event was emitted for the import');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workspace_id=?', [t.workspaceId]), 0, 'no run for the imported people');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [t.workspaceId]), 0, 'no outbound message row');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_consent WHERE workspace_id=?', [t.workspaceId]), 0, 'the import writes no consent row');
  // Control: the same workflows fire for a contact made outside the import, so the checks above could fail.
  await contactNamed(t, 'Control Person', 'control@example.com');
  assert.ok(await count('SELECT COUNT(*) AS n FROM crm_workflow_events WHERE workspace_id=? AND event_type=?', [t.workspaceId, 'contact_created']) >= 1, 'a contact made outside the import raises contact_created');
});

test('import: a member-role login gets 403 and writes nothing, and a member cannot preview either', async () => {
  config.crm.communityImport = true;
  const t = await tenant('w83-role@example.com');
  const groupId = await groupWithChannel(t, 'Role check');
  const member = await login(t, 'member');
  const r = await member.post(t.url(), { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: MEMBERS_CSV, apply: '1' });
  assert.equal(r.statusCode, 403, r.body);
  assert.equal(await countMembers(t), 0);
  const preview = await member.post(t.url(), { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: MEMBERS_CSV });
  assert.equal(preview.statusCode, 403, 'a member cannot preview either');
});

test('import: a blocked member, a revoked group membership and a deleted-contact email are refused with their line; the preview says the same', async () => {
  config.crm.communityImport = true;
  const t = await tenant('w83-refuse@example.com');
  const groupId = await groupWithChannel(t, 'Refusals');
  const blocked = await contactNamed(t, 'Blocked Person', 'blocked@example.com');
  await q("INSERT INTO mem_members (workspace_id, project_id, contact_id, display_name, email, status) VALUES (?,?,?,?,?,'blocked')", [t.workspaceId, t.projectId, blocked.id, 'Blocked Person', 'blocked@example.com']);
  const rev = await members.addMember(t.scope, { email: 'revoked@example.com', name: 'Revoked Person' });
  await community.addMemberToGroup(t.scope, { group_id: groupId, member_id: rev.id });
  await q("UPDATE mem_group_members SET status='revoked' WHERE group_id=? AND member_id=?", [groupId, rev.id]);
  const gone = await contactNamed(t, 'Gone Person', 'gone@example.com');
  await q('UPDATE crm_contacts SET deleted_at=NOW(3) WHERE id=?', [gone.id]);
  const csv = 'email,name\nblocked@example.com,Blocked Again\nrevoked@example.com,Revoked Again\ngone@example.com,Gone Again\nfresh@example.com,Fresh Person\n';
  const payload = { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: csv };
  const preview = (await t.b.post(t.url(), payload)).json().result.preview;
  assert.equal(preview.members.valid, 1, 'only the new person is ready');
  assert.deepEqual(preview.members.refused.map((r) => r.line).sort(), [2, 3, 4]);
  const applied = (await t.b.post(t.url(), { ...payload, apply: '1' })).json().result;
  assert.equal(applied.members_added, 1);
  assert.deepEqual(applied.refused.map((r) => r.line).sort(), [2, 3, 4], 'apply refuses the same rows as the preview');
  assert.equal((await one('SELECT status FROM mem_members WHERE workspace_id=? AND project_id=? AND contact_id=?', [t.workspaceId, t.projectId, blocked.id])).status, 'blocked', 'not re-activated');
  assert.equal((await one('SELECT status FROM mem_group_members WHERE group_id=? AND member_id=?', [groupId, rev.id])).status, 'revoked', 'not re-activated');
  assert.equal(await count("SELECT COUNT(*) AS n FROM mem_group_members WHERE group_id=? AND status='active'", [groupId]), 1, 'only the fresh person joined');
});

test('import: a CSV of only commas or blank lines is an empty result, not an error', async () => {
  config.crm.communityImport = true;
  const t = await tenant('w83-blank@example.com');
  const groupId = await groupWithChannel(t, 'Blank file');
  const blank = { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: ',,,\n\n,,\n', posts_csv: ' \n,,\n' };
  const preview = await t.b.post(t.url(), blank);
  assert.equal(preview.statusCode, 200, preview.body);
  assert.deepEqual(preview.json().result.preview.members, { valid: 0, refused: [] });
  const applied = await t.b.post(t.url(), { ...blank, apply: '1' });
  assert.equal(applied.statusCode, 200, applied.body);
  assert.equal(applied.json().result.members_added, 0);
  assert.equal(applied.json().result.posts_added, 0);
});

test('import: only an explicit yes applies; "0", "false", "no" and empty are a preview and write nothing', async () => {
  config.crm.communityImport = true;
  const t = await tenant('w83-confirm@example.com');
  const groupId = await groupWithChannel(t, 'Confirm');
  for (const apply of ['0', 'false', 'no', 0, false, '']) {
    const r = await t.b.post(t.url(), { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: MEMBERS_CSV, apply });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().result.mode, 'preview', `apply=${JSON.stringify(apply)} is a preview`);
  }
  assert.equal(await countMembers(t), 0, 'no preview wrote a member');
  const r = await t.b.post(t.url(), { action: 'import-community', tab: 'communities', group_id: groupId, members_csv: MEMBERS_CSV, apply: 'yes' });
  assert.equal(r.json().result.mode, 'applied', 'yes applies');
});
