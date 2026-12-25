// test/simple.finish.test.js — Simple mode plan 1, deferred minors (ledger 2026-10-04, closed 2026-10-06).
// 1. fmt(usd,'usd') trims to at most 4 decimals with a floor of 2 under $1.
// 2. fmt(x,'date') reads like "Oct 4, 2026", same UTC calendar day as before.
// 3. Crawl-rule `fix` text in the Simple dictionary is plain (no 301 / canonical / JSON-LD ...).
// 4. The mode switch keeps the query string on return.
// 5. A legacy API key without created_by acts as the workspace owner (owner-fallback SELECT).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

const ok = await dbAvailable();
const { buildApp, fmt } = await import('../src/app.js');
const { one } = await import('../src/db.js');
const { words } = await import('../src/simple/dictionary.js');
const { RULES } = await import('../src/engines/rules.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup(email = 'finish@example.com') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'Finish User', workspace: 'Finish Co' } });
  assert.equal(res.statusCode, 302);
  return cookieFrom(res);
}

test("fmt(v,'usd') drops trailing zeros under $1 and keeps cents above", () => {
  assert.equal(fmt(0.02, 'usd'), '$0.02');
  assert.equal(fmt(0.018, 'usd'), '$0.018');
  assert.equal(fmt(0.0036, 'usd'), '$0.0036');
  assert.equal(fmt(0.00004, 'usd'), '$0.00');
  assert.equal(fmt(0, 'usd'), '$0.00');
  assert.equal(fmt('0.2360', 'usd'), '$0.236');
  assert.equal(fmt(12.5, 'usd'), '$12.50');
  assert.equal(fmt(1, 'usd'), '$1.00');
  assert.equal(fmt(null, 'usd'), '—');
});

test("fmt(v,'date') prints a readable date on the same UTC day", () => {
  assert.equal(fmt('2026-10-04', 'date'), 'Oct 4, 2026');
  assert.equal(fmt(new Date('2026-10-04T23:30:00Z'), 'date'), 'Oct 4, 2026');
  assert.equal(fmt('2026-01-01T00:00:00Z', 'date'), 'Jan 1, 2026');
  assert.equal(fmt('not a date', 'date'), '—');
  assert.equal(fmt(null, 'date'), '—');
});

test('every crawl rule has a plain-words fix in the Simple dictionary', () => {
  const JARGON = /\b(301|canonical|JSON-?LD|H[12]|alt attribute|noindex|TLS|DNS|hreflang|ISO \d|schema\.org|https:\/\/|Strict-Transport|robots\.txt|sitemap\.xml|lazy-load|inline|reciprocal|queries|hop)\b|<meta|lang="/i;
  for (const r of RULES) {
    const w = words(r.id);
    assert.ok(w.fix, r.id);
    assert.notEqual(w.fix, r.fix, `${r.id}: Simple fix still the engine text`);
    assert.doesNotMatch(w.fix, JARGON, `${r.id}: "${w.fix}"`);
  }
});

test('the mode switch returns to the page with its query string', async () => {
  const cookie = await signup();
  const page = await app.inject({ method: 'GET', url: '/overview?from=switch&x=1', headers: { cookie } });
  assert.equal(page.statusCode, 200);
  const nexts = [...page.body.matchAll(/name="next" value="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(nexts.length >= 1, 'a mode switch form is on the page');
  for (const n of nexts) assert.equal(n, '/overview?from=switch&amp;x=1');
  const res = await browserRequest(app, { method: 'POST', url: '/ui/mode', headers: { cookie }, payload: { mode: 'advanced', next: '/overview?from=switch&x=1' } });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/overview?from=switch&x=1');
  // still refuses off-site and protocol-relative targets
  for (const bad of ['//evil.example/x?y=1', 'https://evil.example/?a=b', '/ok?x=1 2']) {
    const r = await browserRequest(app, { method: 'POST', url: '/ui/mode', headers: { cookie }, payload: { mode: 'simple', next: bad } });
    assert.equal(r.headers.location, '/overview', bad);
  }
});

test('a legacy API key without created_by acts as the workspace owner', async () => {
  await signup('owner@example.com');
  const owner = await one('SELECT id, workspace_id FROM users WHERE email = ?', ['owner@example.com']);
  const { createKey, lookupKey } = await import('../src/api/keys.js');
  const k = await createKey({ workspaceId: owner.workspace_id, userId: null, scopes: ['read'] });
  const row = await one('SELECT created_by FROM api_keys WHERE id = ?', [k.id]);
  assert.equal(row.created_by, null, 'legacy shape: no creator');
  const found = await lookupKey(`Bearer ${k.raw}`);
  assert.ok(found, 'key resolves');
  assert.equal(Number(found.user.id), Number(owner.id));
  assert.equal(found.user.role, 'owner');
  assert.equal(found.user.ui_mode, 'simple', 'same column list as the created_by path');
  assert.ok('session_version' in found.user && 'deactivated_at' in found.user && 'email_verified_at' in found.user);
});
