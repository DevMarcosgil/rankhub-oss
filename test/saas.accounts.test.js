import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, verifyPassword } = await import('../src/auth.js');
const { issueAccountToken, consumeAccountToken, emailAccountToken, createInvitation, acceptInvitation, tokenHash } = await import('../src/accounts.js');
const { safeRedirect, can, permissionFor } = await import('../src/security.js');
const { config } = await import('../src/config.js');
// No recovery test may use a developer's real mailbox configuration.
config.smtp = { host: '', port: 587, user: '', pass: '', from: '' };
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function browser(seed = {}) {
  const jar = new Map(Object.entries(seed));
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const receive = res => {
    const set = [].concat(res.headers['set-cookie'] || []);
    for (const line of set) { const [k, ...v] = line.split(';')[0].split('='); jar.set(k, v.join('=')); }
    return res;
  };
  const get = async url => receive(await app.inject({ method: 'GET', url, headers: { cookie: cookie() } }));
  const post = async (url, payload = {}, headers = {}) => {
    const page = await get('/login'); // CSRF cookie is bound to this browser's current session.
    const token = jar.get('rh_csrf');
    assert.ok(token, `server did not issue a CSRF token (${page.statusCode})`);
    return receive(await app.inject({ method: 'POST', url, headers: { cookie: cookie(), 'x-csrf-token': decodeURIComponent(token), ...headers }, payload }));
  };
  return { get, post, cookie, jar };
}
async function identity({ email = 'owner@example.com', role = 'owner', plan = 'free' } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: 'Accounts test', plan });
  await q('UPDATE users SET role = ? WHERE id = ?', [role, userId]);
  const token = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { workspaceId, userId, token, browser: browser({ rh_session: token }) };
}

test('CSRF protects anonymous login/signup, is embedded in native forms, and rejects another session token', async () => {
  const res = await app.inject({ method: 'POST', url: '/signup', payload: { email: 'x@example.com', password: 'longenough123' } });
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().error, 'csrf_invalid');
  const b = browser();
  const form = await b.get('/signup');
  assert.match(form.body, /name="_csrf" value="[A-Za-z0-9_.-]+"/);
  const created = await b.post('/signup', { email: 'x@example.com', password: 'longenough123' });
  assert.equal(created.statusCode, 302);
  assert.equal(created.headers.location, '/setup'); // Day 1 (Dec 20, 2026): signup lands on the setup wizard, not legacy /onboarding
  const oldCsrf = b.jar.get('rh_csrf');
  const denied = await app.inject({ method: 'POST', url: '/projects/new', headers: { cookie: b.cookie(), 'x-csrf-token': decodeURIComponent(oldCsrf) }, payload: { domain: 'example.com' } });
  assert.equal(denied.statusCode, 403, 'anonymous CSRF token cannot authorize a newly logged-in session');
  const project = await b.post('/projects/new', { domain: 'example.com' });
  assert.equal(project.statusCode, 302);
  const crossOrigin = await b.post('/projects/select', { project: '1' }, { origin: 'https://evil.invalid' });
  assert.equal(crossOrigin.statusCode, 403);
});

test('API errors stay JSON and untrusted redirects cannot leave the app', async () => {
  const denied = await app.inject({ url: '/api/catalog' });
  assert.equal(denied.statusCode, 401);
  assert.equal(denied.json().error, 'authentication_required');
  for (const path of ['//evil.invalid', '/\\evil.invalid', '/%5cevil.invalid', '/%2f%2fevil.invalid', '/\r\nLocation: bad']) assert.equal(safeRedirect(path), '/overview');
  assert.equal(safeRedirect('/seo/dashboard?project=3'), '/seo/dashboard?project=3');
  const { browser: b, workspaceId } = await identity();
  const invalid = await b.post('/projects/select', { project: '0', back: '//evil.invalid' });
  assert.equal(invalid.statusCode, 404);
  assert.equal(invalid.headers.location, undefined);
  const project = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [workspaceId, 'Test', 'accounts.example']);
  const redirect = await b.post('/projects/select', { project: String(project.insertId), back: '//evil.invalid' });
  assert.equal(redirect.statusCode, 302);
  assert.equal(redirect.headers.location, '/seo/dashboard');
});

test('password reset tokens are hashed, expire, can be consumed once and revoke all old sessions', async () => {
  const id = await identity();
  const token = await issueAccountToken(id.userId, 'reset');
  const stored = await one('SELECT * FROM account_tokens WHERE user_id = ?', [id.userId]);
  assert.equal(stored.token_hash, tokenHash(token));
  assert.equal(JSON.stringify(stored).includes(token), false);
  const b = browser();
  const page = await b.get(`/reset-password?token=${token}`);
  assert.equal(page.statusCode, 200);
  const attempts = await Promise.all([consumeAccountToken(token, 'reset', 'replacement password 123'), consumeAccountToken(token, 'reset', 'different password 456')]);
  assert.equal(attempts.filter(Boolean).length, 1);
  assert.equal(await consumeAccountToken(token, 'reset', 'another password'), false);
  assert.equal((await id.browser.get('/account')).statusCode, 302);
  const user = await one('SELECT * FROM users WHERE id = ?', [id.userId]);
  assert.equal(user.session_version, 1);
  assert.ok(verifyPassword('replacement password 123', user.password_hash) || verifyPassword('different password 456', user.password_hash));
  const expired = await issueAccountToken(id.userId, 'reset');
  await q('UPDATE account_tokens SET expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE token_hash = ?', [tokenHash(expired)]);
  assert.equal(await consumeAccountToken(expired, 'reset', 'replacement password'), false);
});

test('reset form updates password and verification links are not consumed by GET scanners', async () => {
  const id = await identity();
  const verification = await issueAccountToken(id.userId, 'verify');
  const b = browser();
  assert.equal((await b.get(`/verify-email?token=${verification}`)).statusCode, 200);
  assert.equal((await one('SELECT email_verified_at FROM users WHERE id = ?', [id.userId])).email_verified_at, null);
  assert.equal((await b.post('/verify-email', { token: verification })).statusCode, 200);
  assert.equal((await b.post('/verify-email', { token: verification })).statusCode, 400);
  assert.ok((await one('SELECT email_verified_at FROM users WHERE id = ?', [id.userId])).email_verified_at);
  const reset = await issueAccountToken(id.userId, 'reset');
  const result = await b.post('/reset-password', { token: reset, password: 'new password for reset' });
  assert.equal(result.statusCode, 200);
  assert.match(result.body, /Password updated/);
});

test('recovery responses do not enumerate accounts or expose undelivered tokens', async () => {
  const id = await identity();
  const a = browser(), b = browser();
  const known = await a.post('/forgot-password', { email: 'owner@example.com' });
  const unknown = await b.post('/forgot-password', { email: 'unknown@example.com' });
  assert.equal(known.statusCode, unknown.statusCode);
  const stripCsrf = html => html.replace(/[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}/g, 'TOKEN');
  assert.equal(stripCsrf(known.body), stripCsrf(unknown.body));
  assert.doesNotMatch(known.body, /reset-password\?token=/);
  const delivery = await emailAccountToken({ id: id.userId, email: 'owner@example.com' }, 'reset', { mailer: async () => ({ sent: false }) });
  assert.deepEqual(delivery, { sent: false });
  // Day 1 fix (Dec 20, 2026): a failed send no longer burns the token -- it stays
  // live until its normal expiry so the link works once mail is back. It is still
  // never exposed: the assertions above prove no response contains it.
  assert.equal(Number((await one('SELECT COUNT(*) n FROM account_tokens WHERE user_id = ? AND consumed_at IS NULL', [id.userId])).n), 1);
});

test('verification is required for paid and administrator operations in production', async () => {
  const id = await identity();
  const mode = config.nodeEnv;
  config.nodeEnv = 'production';
  try {
    assert.equal((await id.browser.get('/account')).statusCode, 200);
    assert.equal((await id.browser.get('/settings/api-keys')).statusCode, 403);
    assert.equal((await id.browser.post('/seo/domain-overview', { domain: 'example.com', run: '1' })).statusCode, 403);
    const token = await issueAccountToken(id.userId, 'verify');
    assert.equal((await id.browser.post('/verify-email', { token })).statusCode, 200);
    assert.equal((await id.browser.get('/settings/api-keys')).statusCode, 200);
  } finally { config.nodeEnv = mode; }
});

test('viewers cannot mutate, run, publish or administer; members cannot publish or administer', async () => {
  const viewer = await identity({ email: 'viewer@example.com', role: 'viewer' });
  assert.equal((await viewer.browser.get('/seo/dashboard')).statusCode, 200);
  for (const [url, payload] of [['/projects/new', { domain: 'example.com' }], ['/seo/domain-overview', { run: '1', domain: 'example.com' }], ['/x/social/posts', { body: 'x' }]]) assert.equal((await viewer.browser.post(url, payload)).statusCode, 403, url);
  assert.equal((await viewer.browser.get('/settings/members')).statusCode, 403);
  const member = await identity({ email: 'member@example.com', role: 'member' });
  assert.equal((await member.browser.post('/projects/new', { domain: 'example.com' })).statusCode, 302);
  assert.equal((await member.browser.post('/x/social/posts/123/publish')).statusCode, 403);
  assert.equal((await member.browser.post('/settings/members/invite', { email: 'invite@example.com', role: 'owner' })).statusCode, 403);
});

test('invitations are delivered once, create verified scoped members, and cannot move existing accounts', async () => {
  const owner = await identity();
  let email;
  const result = await createInvitation({ workspaceId: owner.workspaceId, invitedBy: owner.userId, email: 'invite@example.com', role: 'viewer' }, { mailer: async msg => { email = msg; return { sent: true }; } });
  assert.equal(result.ok, true);
  const token = /token=([A-Za-z0-9_-]+)/.exec(email.text)[1];
  const stored = await one('SELECT * FROM workspace_invitations WHERE email = ?', ['invite@example.com']);
  assert.equal(stored.token_hash, tokenHash(token));
  const b = browser();
  const accepted = await b.post('/accept-invite', { token, name: 'New viewer', password: 'viewer password 123' });
  assert.equal(accepted.statusCode, 302);
  const member = await one('SELECT * FROM users WHERE email = ?', ['invite@example.com']);
  assert.equal(member.workspace_id, owner.workspaceId);
  assert.equal(member.role, 'viewer');
  assert.ok(member.email_verified_at);
  assert.equal(await acceptInvitation(token, { password: 'viewer password 123' }), null);
  assert.equal((await createInvitation({ workspaceId: owner.workspaceId, invitedBy: owner.userId, email: 'owner@example.com', role: 'admin' })).ok, false);
});

test('member management is tenant-scoped, preserves owner, and revokes sessions on role change', async () => {
  const a = await identity(), b = await identity({ email: 'second@example.com' });
  assert.equal((await a.browser.post(`/settings/members/${b.userId}/role`, { role: 'viewer' })).statusCode, 404);
  assert.equal((await a.browser.post(`/settings/members/${a.userId}/remove`)).statusCode, 404);
  await q('UPDATE users SET workspace_id = ?, role = "member" WHERE id = ?', [a.workspaceId, b.userId]);
  assert.equal((await a.browser.post(`/settings/members/${b.userId}/role`, { role: 'viewer' })).statusCode, 302);
  const user = await one('SELECT * FROM users WHERE id = ?', [b.userId]);
  assert.equal(user.role, 'viewer'); assert.equal(user.session_version, 1);
});

test('legacy API keys cannot write and newly scoped keys can be revoked without revealing hashes', async () => {
  const owner = await identity();
  const raw = 'rh_' + crypto.randomBytes(24).toString('base64url');
  await q('INSERT INTO api_keys (workspace_id, name, prefix, key_hash) VALUES (?, "legacy", ?, ?)', [owner.workspaceId, raw.slice(0, 10), tokenHash(raw)]);
  const headers = { authorization: `Bearer ${raw}` };
  assert.equal((await app.inject({ url: '/api/catalog', headers })).statusCode, 200);
  // One key system (main's API v1 + SaaS scopes): a key reaches only /api/*, /mcp and ?format=json|csv GETs,
  // so form routes refuse it outright (401); on the API a legacy key has the read scope only (403 on writes).
  assert.equal((await app.inject({ method: 'POST', url: '/projects/new', headers, payload: { domain: 'example.com' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/seo/domain-overview', headers, payload: { run: '1' } })).statusCode, 401);
  assert.equal((await app.inject({ url: '/settings/api-keys', headers })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/projects', headers, payload: { domain: 'example.com' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/tools/seo/domain-overview', headers, payload: { run: true } })).statusCode, 403);
  const created = await owner.browser.post('/settings/api-keys', { name: 'writer', scopes: ['read', 'write'], expires_days: '7' });
  assert.equal(created.statusCode, 200);
  const key = /<code class="block mono">(rh_[A-Za-z0-9_-]+)<\/code>/.exec(created.body)[1];
  const saved = await one('SELECT * FROM api_keys WHERE name = "writer"');
  assert.doesNotMatch(created.body, new RegExp(saved.key_hash));
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/projects', headers: { authorization: `Bearer ${key}` }, payload: { domain: 'example.com' } })).statusCode, 201);
  // write scope without run: a paid tool run is refused even through the API.
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/tools/seo/domain-overview', headers: { authorization: `Bearer ${key}` }, payload: { run: true } })).statusCode, 403);
  await owner.browser.post(`/settings/api-keys/${saved.id}/revoke`);
  assert.equal((await app.inject({ url: '/api/catalog', headers: { authorization: `Bearer ${key}` } })).statusCode, 401);
});

test('logout revokes copied cookies and unrelated workspaces cannot read internal business pages', async () => {
  const owner = await identity();
  const old = owner.browser.cookie();
  for (const path of ['/assets/list', '/apps/agents', '/apps/playbook', '/api/playbook', '/reports/discoveries']) assert.equal((await owner.browser.get(path)).statusCode, 403, path);
  assert.equal((await owner.browser.post('/logout')).statusCode, 302);
  assert.equal((await app.inject({ url: '/api/catalog', headers: { cookie: old } })).statusCode, 401);
});

test('explicit Run forms use POST and GET action URLs cannot mutate saved lists', async () => {
  const owner = await identity();
  const project = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, "Test", "example.com")', [owner.workspaceId]);
  const res = await owner.browser.get(`/seo/backlink-audit?project=${project.insertId}&action=disavow&host=bad.example&run=1`);
  assert.equal(res.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM disavow_lists WHERE project_id = ?', [project.insertId])).n), 0);
  const form = await owner.browser.get('/seo/keyword-overview?keyword=test');
  // Keyword Overview has its own priced form (kw-form); generic tools use the shared tool-head form (inputs).
  assert.match(form.body, /<form class="(?:inputs|kw-form)" method="post"/);
  assert.doesNotMatch(form.body, /<form class="(?:inputs|kw-form)" method="get"/);
  assert.match(form.body, /name="_csrf"/);
});

test('login rate limits are persistent and apply across app instances', async () => {
  const b = browser();
  for (let i = 0; i < 15; i++) assert.equal((await b.post('/login', { email: 'nobody@example.com', password: 'bad' })).statusCode, 401);
  const limited = await b.post('/login', { email: 'nobody@example.com', password: 'bad' });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['retry-after'], '900');
  assert.ok(Number((await one('SELECT MAX(hits) n FROM security_rate_limits')).n) >= 16);
});

test('scope and route permission checks fail closed for unknown roles and admin scope escalation', () => {
  assert.equal(can({ user: { role: 'unknown' } }, 'read'), false);
  assert.equal(can({ user: { role: 'owner' }, kind: 'api-key', scopes: ['admin'] }, 'admin'), false);
  assert.equal(permissionFor({ method: 'POST', url: '/seo/backlink-audit', body: { action: 'disavow', run: '1' } }), 'write');
});

test('concurrent project creation cannot exceed the free workspace cap', async () => {
  const owner = await identity();
  const a = browser({ rh_session: owner.token }), b = browser({ rh_session: owner.token });
  const replies = await Promise.all([a.post('/projects/new', { domain: 'first.example' }), b.post('/projects/new', { domain: 'second.example' })]);
  assert.deepEqual(replies.map(r => r.statusCode).sort(), [302, 400]);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM projects WHERE workspace_id = ?', [owner.workspaceId])).n), 1);
});
