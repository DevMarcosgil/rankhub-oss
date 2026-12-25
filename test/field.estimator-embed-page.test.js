// test/field.estimator-embed-page.test.js - RX-w7-05: Field > Add Instant Estimator to your site. The owner pastes a link; the page
// returns the snippets and a preview of the framed form. Only the embed route can be framed by another site; every other estimator
// page keeps frame-ancestors 'self'. Another workspace's link is never accepted. Real app, real test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-embed-page-'));
process.env.FILE_STORAGE_DIR = STORE;
process.env.GEOCODE_ENABLED = '0';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const E = await import('../src/field/estimator.js');
const K = await import('../src/field/estimator-embed-kit.js');
const { SANDBOX, EMBED_CSP, PAGE_CSP } = await import('../src/field/estimator-embed.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `Acme ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  return { scope, pid: p.insertId, workspaceId, userId, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
const anon = () => createBrowser(app);

test('the page lists the project links without tokens, and a pasted link gives the iframe and script snippets', async () => {
  const t = await tenant('a@embed.test');
  const link = await E.createEstimator(t.scope, { name: 'Yard sign' });
  const url = `/field/estimator-embed?format=json&project=${t.pid}`;
  const first = await t.b.get(url);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().extra.kit, null);
  assert.equal(first.json().extra.links[0].name, 'Yard sign');
  assert.ok(!first.body.includes(link.token), 'the token is never listed');
  const shown = await t.b.post(url, { action: 'show', link: `https://ops.example.com/estimate/${link.token}` });
  assert.equal(shown.statusCode, 200, shown.body);
  const kit = shown.json().extra.kit;
  assert.match(kit.iframe, new RegExp(`sandbox="${SANDBOX}"`));
  assert.match(kit.iframe, /referrerpolicy="no-referrer"/);
  assert.ok(kit.iframe.includes(`/estimate/${link.token}/embed"`));
  assert.match(kit.script, /widgets\/estimate\.js/);
  assert.equal(kit.preview_path, `/estimate/${link.token}/embed`);
  const html = await t.b.post(`/field/estimator-embed?project=${t.pid}`, { action: 'show', link: link.token });
  assert.equal(html.statusCode, 200, html.body);
  assert.match(html.body, /<iframe src="\/estimate\/[A-Za-z0-9_-]{43}\/embed"[^>]*sandbox="allow-forms/);
  assert.match(html.body, /referrerpolicy="no-referrer"/);
});

test('refusals: not a link, another workspace link, a turned-off link; nothing about another workspace leaks', async () => {
  const a = await tenant('a2@embed.test');
  const b = await tenant('b2@embed.test');
  const mine = await E.createEstimator(a.scope, { name: 'Mine' });
  const theirs = await E.createEstimator(b.scope, { name: 'Theirs' });
  const url = `/field/estimator-embed?format=json&project=${a.pid}`;
  const junk = await a.b.post(url, { action: 'show', link: 'hello' });
  assert.equal(junk.statusCode, 400);
  const other = await a.b.post(url, { action: 'show', link: `/estimate/${theirs.token}` });
  assert.equal(other.statusCode, 404, 'a link of another workspace reads as unknown');
  assert.ok(!other.body.includes('Theirs') && !other.body.includes(theirs.token.slice(-6)));
  await E.setEstimatorActive(a.scope, { id: mine.id, active: false });
  const off = await a.b.post(url, { action: 'show', link: `/estimate/${mine.token}` });
  assert.equal(off.statusCode, 409);
  await assert.rejects(() => K.embedKitFor(b.scope, `/estimate/${mine.token}`, 'https://x.example'), (e) => e.statusCode === 404);
  // the same workspace, another project: not accepted either
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example']);
  await E.setEstimatorActive(a.scope, { id: mine.id, active: true });
  await assert.rejects(() => K.embedKitFor({ workspaceId: a.workspaceId, projectId: p2.insertId, userId: a.userId }, `/estimate/${mine.token}`, 'https://x.example'), (e) => e.statusCode === 404);
});

test('a role without money.view is refused the page', async () => {
  const t = await tenant('perm@embed.test');
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@embed.test', hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: 'Crew', permissions: ['jobs.view'] });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  const b = createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.workspaceId)}` });
  const page = await b.get(`/field/estimator-embed?format=json&project=${t.pid}`);
  assert.equal(page.statusCode, 403);
});

test('only the embed route may be framed by another site: it says frame-ancestors *, the full page and a missing page say self', async () => {
  const t = await tenant('frame@embed.test');
  const link = await E.createEstimator(t.scope, { name: 'Framed' });
  const embed = await anon().get(`/estimate/${link.token}/embed`);
  assert.equal(embed.statusCode, 200);
  assert.equal(embed.headers['content-security-policy'], EMBED_CSP);
  assert.match(embed.headers['content-security-policy'], /frame-ancestors \*$/);
  const full = await anon().get(`/estimate/${link.token}`);
  assert.equal(full.statusCode, 200);
  assert.equal(full.headers['content-security-policy'], PAGE_CSP);
  assert.equal(PAGE_CSP, "frame-ancestors 'self'");
  const missingFull = await anon().get('/estimate/' + 'A'.repeat(43));
  assert.equal(missingFull.statusCode, 404);
  assert.equal(missingFull.headers['content-security-policy'], PAGE_CSP);
  // every other public estimator route is not framable by another site either
  for (const p of ['/manual', '/pdf', '/address']) {
    const r = await anon().get(`/estimate/${link.token}${p}`);
    const csp = String(r.headers['content-security-policy'] || '');
    assert.doesNotMatch(csp, /frame-ancestors \*/, `${p} stays unframed`);
  }
});
