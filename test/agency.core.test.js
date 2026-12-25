// test/agency.core.test.js - agency mode, sub-accounts, staff access, eject / transfer, white-label brand and domains,
// per-account report, SaaS user limits (migrations 304-305). Every test that touches another agency's account asserts the
// refusal. Fixture data is fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant, addUser, newSub, JSON_H, sessionFor } from './agency.helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const core = await import('../src/agency/core.js');
const { createKey } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); core.clearBrandCache(); });

test('agency mode: only the owner of an Agency-plan workspace can switch it on', async () => {
  const free = await tenant(app, 'free@example.com', { plan: 'free' });
  const denied = await free.post('/agency/enable');
  assert.equal(denied.statusCode, 402, denied.body);
  assert.equal(Number((await one('SELECT is_agency FROM workspaces WHERE id = ?', [free.workspaceId])).is_agency), 0);

  const a = await tenant(app, 'owner@example.com', { plan: 'agency' });
  const admin = await addUser(app, a.workspaceId, 'admin@example.com', 'admin');
  assert.equal((await admin.post('/agency/enable')).statusCode, 403, 'an admin who is not the owner cannot');
  const member = await addUser(app, a.workspaceId, 'member@example.com', 'member');
  assert.equal((await member.post('/agency/enable')).statusCode, 403);
  assert.equal((await a.post('/agency/enable')).statusCode, 200);
  assert.equal(Number((await one('SELECT is_agency FROM workspaces WHERE id = ?', [a.workspaceId])).is_agency), 1);
});

test('every agency action refuses a workspace that is not an agency, a member, and an API key', async () => {
  const notAgency = await tenant(app, 'plain@example.com', { plan: 'agency', agencyOn: false });
  const r = await notAgency.post('/agency/sub-accounts', { name: 'Nope', domain: 'nope.example' });
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error, 'not_agency');

  const a = await tenant(app, 'ag@example.com', { agencyOn: true });
  const member = await addUser(app, a.workspaceId, 'm@example.com', 'member');
  assert.equal((await member.post('/agency/sub-accounts', { name: 'X', domain: 'x.example' })).statusCode, 403, 'a member cannot reach the agency tools');
  assert.equal((await member.get('/agency')).statusCode, 403);

  const key = await createKey({ workspaceId: a.workspaceId, userId: a.userId, scopes: ['read', 'run', 'write', 'publish'] });
  for (const [method, url] of [['POST', '/agency/sub-accounts'], ['GET', '/agency'], ['POST', '/agency/brand']]) {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${key.raw}`, ...JSON_H }, payload: method === 'POST' ? { name: 'K', domain: 'k.example' } : undefined });
    assert.ok([401, 403].includes(res.statusCode), `${method} ${url} with an API key -> ${res.statusCode}`);
  }
  assert.equal(await one('SELECT id FROM workspaces WHERE name = ?', ['K']), null);
});

test('a sub-account is created under the agency with a project, apps and the agency owner as admin', async () => {
  const a = await tenant(app, 'ag@example.com', { agencyOn: true });
  const sub = await newSub(a, 'Acme Roofing');
  const ws = await one('SELECT * FROM workspaces WHERE id = ?', [sub.id]);
  assert.equal(Number(ws.parent_workspace_id), a.workspaceId);
  assert.equal(ws.plan, 'free');
  assert.equal(Number(ws.is_agency), 0, 'a sub-account is never an agency');
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [sub.id]);
  assert.equal(project.domain, 'acmeroofing.example');
  const member = await one('SELECT role FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [a.userId, sub.id]);
  assert.equal(member.role, 'admin');
  const apps = await q("SELECT app FROM workspace_apps WHERE workspace_id = ? AND status = 'active' ORDER BY app", [sub.id]);
  assert.deepEqual(apps.map((r) => r.app), ['seo'], 'no agency plan named: the sub-account gets its free base plan bundle (PLANS.free.apps)');
  // The agency owner's own login is untouched: still in the agency workspace.
  assert.equal(Number((await one('SELECT workspace_id FROM users WHERE id = ?', [a.userId])).workspace_id), a.workspaceId);
  const bad = await a.post('/agency/sub-accounts', { name: 'Bad', domain: 'not a domain' });
  assert.equal(bad.statusCode, 400);
  assert.equal(await one('SELECT id FROM workspaces WHERE name = ?', ['Bad']), null);
});

test('agency B cannot see, change, eject or load into agency A\'s sub-account', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  const sub = await newSub(a, 'Acme Roofing');
  const planB = (await b.post('/agency/plans', { name: 'B plan', price: '10', apps: ['seo'] })).json();
  const snapB = await (async () => (await b.post('/agency/snapshots', { name: 'B snap', project_id: b.projectId })).json())();
  for (const [url, payload] of [
    [`/agency/sub-accounts/${sub.id}/eject`, {}],
    [`/agency/sub-accounts/${sub.id}/plan`, { plan_id: planB.id }],
    [`/agency/sub-accounts/${sub.id}/staff`, { user_id: b.userId, action: 'grant', role: 'admin' }],
    [`/agency/sub-accounts/${sub.id}/transfer`, { to_agency_id: a.workspaceId }],
    [`/agency/snapshots/${snapB.id}/load`, { target_workspace_id: sub.id, project_id: sub.project_id }],
  ]) {
    const res = await b.post(url, payload);
    assert.equal(res.statusCode, 404, `${url} -> ${res.statusCode} ${res.body}`);
  }
  assert.equal(Number((await one('SELECT parent_workspace_id FROM workspaces WHERE id = ?', [sub.id])).parent_workspace_id), a.workspaceId);
  assert.equal(await one('SELECT 1 AS x FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [b.userId, sub.id]), null, 'B never became a member');
  const listB = (await b.get('/agency?tab=sub-accounts')).json();
  assert.equal(listB.subs.length, 0);
  assert.equal((await b.get('/agency?tab=reports')).json().report.length, 0);
});

test('white-label: validated brand shows on the agency\'s sub-accounts only, hostile values are refused', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const other = await tenant(app, 'other@example.com', { plan: 'pro' });
  const sub = await newSub(a, 'Acme Roofing');
  for (const bad of [{ primary_color: 'red' }, { primary_color: '#fff;}</style><script>x' }, { logo_url: 'javascript:alert(1)' }, { logo_url: 'http://insecure.example/logo.png' }, { support_email: 'not-an-email' }]) {
    assert.equal((await a.post('/agency/brand', { brand_name: 'Bright Roof', ...bad })).statusCode, 400, JSON.stringify(bad));
  }
  assert.equal(await one('SELECT workspace_id FROM agency_brand WHERE workspace_id = ?', [a.workspaceId]), null, 'a refused save stores nothing');
  const saved = await a.post('/agency/brand', { brand_name: 'Bright Roof', primary_color: '#AA2200', accent_color: '#003366', logo_url: 'https://cdn.example.com/logo.png', support_email: 'help@brightroof.example' });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal((await one('SELECT primary_color FROM agency_brand WHERE workspace_id = ?', [a.workspaceId])).primary_color, '#aa2200');
  // The sub-account's pages carry the brand name and the colour token.
  const { sessionFor: sf } = await import('./agency.helpers.js');
  const { createBrowser } = await import('./helpers.js');
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [a.userId, sub.id, 'admin']);
  await q('UPDATE users SET workspace_id = ?, role = ? WHERE id = ?', [sub.id, 'admin', a.userId]);
  const inSub = createBrowser(app, { cookie: `rh_session=${sf(a.userId, sub.id)}` });
  const page = await inSub.get('/settings/workspace');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Bright Roof/);
  assert.match(page.body, /:root\[data-shell="classic"\]\{--accent:#aa2200;--brand-2:#003366\}/);
  assert.ok(!page.body.includes('<script>x'));
  // An unrelated workspace is not rebranded.
  const plain = await other.b.get('/settings/workspace');
  assert.ok(!plain.body.includes('Bright Roof'));
  assert.ok(!plain.body.includes('#aa2200'));
  assert.equal(core.brandCss({ primary_color: '</style>' }), '');
});

test('domains: only a published TXT token verifies; a verified app domain brands the sign-in page; one domain, one workspace', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  await a.post('/agency/brand', { brand_name: 'Bright Roof', primary_color: '#aa2200' });
  const { config } = await import('../src/config.js');
  const realUrl = config.appUrl;
  config.appUrl = 'https://ops.example.com';
  try {
    for (const bad of ['localhost', '10.1.2.3', 'ops.example.com', 'app.ops.example.com', 'https://x.example.com', 'a_b.example.com']) {
      assert.equal((await a.post('/agency/domains', { domain: bad })).statusCode, 400, bad);
    }
  } finally { config.appUrl = realUrl; }
  const added = (await a.post('/agency/domains', { domain: 'App.Bright.Example', purpose: 'app' })).json();
  assert.equal(added.domain, 'app.bright.example');
  assert.match(added.verify_token, /^[a-f0-9]{32}$/);
  assert.equal((await b.post('/agency/domains', { domain: 'app.bright.example' })).statusCode, 409, 'another workspace cannot claim it');
  const row = await one('SELECT id FROM workspace_domains WHERE domain = ?', ['app.bright.example']);
  // Not verified yet: the sign-in page on that host is the default look.
  let login = await app.inject({ method: 'GET', url: '/login', headers: { host: 'app.bright.example' } });
  assert.ok(!login.body.includes('Bright Roof'));
  // A record with the wrong token, then none, then the right one.
  const real = core.deps.resolveTxt;
  try {
    core.deps.resolveTxt = async () => [['wrong-token']];
    assert.equal((await a.post(`/agency/domains/${row.id}/verify`)).json().verified, false);
    core.deps.resolveTxt = async () => { const e = new Error('nx'); e.code = 'ENOTFOUND'; throw e; };
    assert.equal((await a.post(`/agency/domains/${row.id}/verify`)).json().verified, false);
    assert.equal((await b.post(`/agency/domains/${row.id}/verify`)).statusCode, 404, 'another agency cannot verify it');
    core.deps.resolveTxt = async () => [[added.verify_token.slice(0, 10)], [added.verify_token]];
    assert.equal((await a.post(`/agency/domains/${row.id}/verify`)).json().verified, true);
  } finally { core.deps.resolveTxt = real; }
  core.clearBrandCache();
  login = await app.inject({ method: 'GET', url: '/login', headers: { host: 'app.bright.example' } });
  assert.match(login.body, /Bright Roof/);
  assert.match(login.body, /--accent:#aa2200/);
  const elsewhere = await app.inject({ method: 'GET', url: '/login', headers: { host: 'other.example.org' } });
  assert.ok(!elsewhere.body.includes('Bright Roof'));
});

test('staff access: granting puts an agency team member in the account; revoking moves them back out of it', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const staff = await addUser(app, a.workspaceId, 'staff@example.com', 'admin');
  const sub = await newSub(a, 'Acme Roofing');
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/staff`, { user_id: staff.userId, action: 'grant', role: 'viewer' })).statusCode, 200);
  assert.equal((await one('SELECT role FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [staff.userId, sub.id])).role, 'viewer');
  // Someone who is not on the agency team cannot be granted.
  const stranger = await tenant(app, 'stranger@example.com', { plan: 'pro' });
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/staff`, { user_id: stranger.userId, action: 'grant', role: 'admin' })).statusCode, 404);
  assert.equal(await one('SELECT 1 AS x FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [stranger.userId, sub.id]), null);
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/staff`, { user_id: staff.userId, action: 'grant', role: 'owner' })).statusCode, 400, 'owner is not a grantable role');
  // The staff member is working inside the account, then access is removed.
  await q('UPDATE users SET workspace_id = ?, role = ? WHERE id = ?', [sub.id, 'viewer', staff.userId]);
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/staff`, { user_id: staff.userId, action: 'revoke' })).statusCode, 200);
  const u = await one('SELECT workspace_id, role FROM users WHERE id = ?', [staff.userId]);
  assert.equal(Number(u.workspace_id), a.workspaceId, 'moved back to the agency');
  assert.equal(u.role, 'admin');
  assert.equal(await one('SELECT 1 AS x FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [staff.userId, sub.id]), null);
});

test('eject is the owners call: an admin who is not the owner is refused and nothing changes', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const admin = await addUser(app, a.workspaceId, 'admin@example.com', 'admin');
  const sub = await newSub(a, 'Acme Roofing');
  assert.equal((await admin.post(`/agency/sub-accounts/${sub.id}/eject`)).statusCode, 403);
  assert.equal(Number((await one('SELECT parent_workspace_id FROM workspaces WHERE id = ?', [sub.id])).parent_workspace_id), a.workspaceId);
});

test('eject: the owner detaches the account', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const plan = (await a.post('/agency/plans', { name: 'Starter', price: '49', apps: ['seo', 'crm'] })).json();
  const sub = await newSub(a, 'Acme Roofing', { plan_id: plan.id });
  assert.equal((await one("SELECT status FROM saas_subscriptions WHERE sub_workspace_id = ?", [sub.id])).status, 'active');
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/eject`)).statusCode, 200);
  assert.equal((await one('SELECT parent_workspace_id FROM workspaces WHERE id = ?', [sub.id])).parent_workspace_id, null);
  assert.equal((await one('SELECT status FROM saas_subscriptions WHERE sub_workspace_id = ?', [sub.id])).status, 'canceled');
  assert.equal(await one('SELECT 1 AS x FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [a.userId, sub.id]), null);
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/plan`, { plan_id: plan.id })).statusCode, 404, 'it is no longer the agency\'s');
});

test('transfer: the token is hashed, bound to the receiving agency, single use and expires', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  const c = await tenant(app, 'c@example.com', { agencyOn: true });
  const sub = await newSub(a, 'Acme Roofing');
  const offer = (await a.post(`/agency/sub-accounts/${sub.id}/transfer`, { to_agency_id: b.workspaceId })).json();
  assert.match(offer.token, new RegExp(`^rhx_${a.workspaceId}\\.[A-Za-z0-9_-]{43}$`));
  const stored = await one('SELECT token_hash FROM agency_transfers WHERE sub_workspace_id = ?', [sub.id]);
  assert.notEqual(stored.token_hash, offer.token);
  assert.equal(stored.token_hash.length, 64);
  assert.equal((await c.post('/agency/transfers/accept', { token: offer.token })).statusCode, 404, 'a third agency cannot take it');
  assert.equal((await b.post('/agency/transfers/accept', { token: `rhx_${a.workspaceId}.${'A'.repeat(43)}` })).statusCode, 404, 'a guessed token fails');
  const bAdmin = await addUser(app, b.workspaceId, 'badmin@example.com', 'admin');
  assert.equal((await bAdmin.post('/agency/transfers/accept', { token: offer.token })).statusCode, 403, 'only the receiving owner accepts');
  assert.equal((await b.post('/agency/transfers/accept', { token: offer.token, confirm: '1' })).statusCode, 200);
  assert.equal(Number((await one('SELECT parent_workspace_id FROM workspaces WHERE id = ?', [sub.id])).parent_workspace_id), b.workspaceId);
  assert.equal(await one('SELECT 1 AS x FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [a.userId, sub.id]), null, 'the old agency lost access');
  assert.equal((await one('SELECT role FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [b.userId, sub.id])).role, 'admin');
  assert.equal((await b.post('/agency/transfers/accept', { token: offer.token })).statusCode, 404, 'single use');
  // Expiry.
  const sub2 = await newSub(a, 'Second Roofing');
  const offer2 = (await a.post(`/agency/sub-accounts/${sub2.id}/transfer`, { to_agency_id: b.workspaceId })).json();
  await q('UPDATE agency_transfers SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE sub_workspace_id = ?', [sub2.id]);
  assert.equal((await b.post('/agency/transfers/accept', { token: offer2.token })).statusCode, 404);
  assert.equal(Number((await one('SELECT parent_workspace_id FROM workspaces WHERE id = ?', [sub2.id])).parent_workspace_id), a.workspaceId);
});

test('location report: counts per client account, nothing from inside them', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const sub = await newSub(a, 'Acme Roofing');
  const other = await tenant(app, 'other@example.com', { plan: 'pro' });
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [sub.id, sub.project_id, 'Jane Customer', 'jane.customer@example.com']);
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [sub.id, sub.project_id, 'Joe Customer', 'joe.customer@example.com']);
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [other.workspaceId, other.projectId, 'Not Mine', 'not.mine@example.com']);
  const res = await a.get('/agency?tab=reports');
  const rows = res.json().report;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].contacts, 2);
  assert.equal(rows[0].members, 1, 'the agency owner who was granted access is the only member');
  assert.ok(!res.body.includes('customer@example.com') && !res.body.includes('Not Mine'));
});

test('SaaS user limit: invitations stop at the plan\'s limit; agency staff do not count', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const plan = (await a.post('/agency/plans', { name: 'Solo', price: '10', apps: ['seo', 'crm'], max_users: 1 })).json();
  const sub = await newSub(a, 'Acme Roofing', { plan_id: plan.id });
  const { createInvitation } = await import('../src/accounts.js');
  const mailer = async () => ({ sent: true });
  // Only agency staff are in the account so far: seats used = 0.
  let r = await createInvitation({ workspaceId: sub.id, invitedBy: a.userId, email: 'owner@acme.example', role: 'admin' }, { mailer });
  assert.equal(r.ok, true, JSON.stringify(r));
  r = await createInvitation({ workspaceId: sub.id, invitedBy: a.userId, email: 'second@acme.example', role: 'member' }, { mailer });
  assert.equal(r.ok, false, 'a waiting invitation holds the one seat');
  assert.match(r.error, /allows 1 user/);
  // The invitee accepts; the seat is now used and the next invitation is refused.
  const { acceptInvitation } = await import('../src/accounts.js');
  const raw = 'T'.repeat(43);
  const { tokenHash } = await import('../src/accounts.js');
  await q('UPDATE workspace_invitations SET token_hash = ? WHERE workspace_id = ? AND email = ?', [tokenHash(raw), sub.id, 'owner@acme.example']);
  assert.ok(await acceptInvitation(raw, { name: 'Owner', password: 'longenough123' }));
  r = await createInvitation({ workspaceId: sub.id, invitedBy: a.userId, email: 'third@acme.example', role: 'member' }, { mailer });
  assert.equal(r.ok, false);
  // Another workspace with no plan limit is unaffected.
  const free = await tenant(app, 'free@example.com', { plan: 'pro' });
  assert.equal((await createInvitation({ workspaceId: free.workspaceId, invitedBy: free.userId, email: 'x@free.example', role: 'member' }, { mailer })).ok, true);
  // The Members page cannot mint an owner by invitation.
  assert.equal((await createInvitation({ workspaceId: free.workspaceId, invitedBy: free.userId, email: 'y@free.example', role: 'owner' }, { mailer })).ok, false);
});

test('creating an account with an owner email sends the invitation as owner, only through the send path', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const sent = [];
  const sub = await core.createSubAccount(await core.agencyRow(a.workspaceId), a.user, { name: 'Acme Roofing', domain: 'acme.example', owner_email: 'boss@acme.example' }, { mailer: async (m) => { sent.push(m); return { sent: true }; } });
  assert.equal(sub.invite.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'boss@acme.example');
  assert.equal((await one('SELECT role FROM workspace_invitations WHERE workspace_id = ?', [sub.id])).role, 'owner');
  const down = await core.createSubAccount(await core.agencyRow(a.workspaceId), a.user, { name: 'Down Roofing', domain: 'down.example', owner_email: 'boss@down.example' }, { mailer: async () => ({ sent: false }) });
  assert.equal(down.invite.ok, false, 'a failed send is reported, and the account still exists');
  assert.ok(await one('SELECT id FROM workspaces WHERE id = ?', [down.id]));
  void sessionFor;
});

test('leaving an agency (eject or transfer) removes the plan and paid apps the agency granted', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  const plan = (await a.post('/agency/plans', { name: 'Big', price: '99', apps: ['seo', 'crm', 'field', 'books'] })).json();
  const s1 = await newSub(a, 'Ejected Co', { plan_id: plan.id });
  const s2 = await newSub(a, 'Moved Co', { plan_id: plan.id });
  const active = async (id) => (await q("SELECT app FROM workspace_apps WHERE workspace_id = ? AND status = 'active' ORDER BY app", [id])).map((r) => r.app);
  assert.deepEqual(await active(s1.id), ['books', 'crm', 'field', 'seo']);
  await a.post(`/agency/sub-accounts/${s1.id}/eject`);
  assert.deepEqual(await active(s1.id), ['seo']);
  assert.equal((await one('SELECT plan FROM workspaces WHERE id = ?', [s1.id])).plan, 'free');
  const offer = (await a.post(`/agency/sub-accounts/${s2.id}/transfer`, { to_agency_id: b.workspaceId })).json();
  await b.post('/agency/transfers/accept', { token: offer.token, confirm: '1' });
  assert.deepEqual(await active(s2.id), ['seo']);
  assert.equal((await one('SELECT plan FROM workspaces WHERE id = ?', [s2.id])).plan, 'free');
});
