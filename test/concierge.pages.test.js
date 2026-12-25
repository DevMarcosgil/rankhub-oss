// test/concierge.pages.test.js — Concierge Plan A pages: the entitlement gate (page, JSON, POST, the spec URL), the
// Refer page by POST, each side's JSON, the views render, permissions, CSV and the phone nav. Every name is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');
const { signSession } = await import('../src/auth.js');
const { mobileNav } = await import('../src/ui/mobile-nav.js');
const { findToolkit, appHome } = await import('../src/ia.js');
const moves = await import('../src/concierge/moves.js');
const requests = await import('../src/concierge/requests.js');
const { world, member, baseMove } = await import('./concierge.fixtures.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
const browserFor = (w, uid = w.userId) => createBrowser(app, { cookie: `rh_session=${session(uid, w.workspaceId)}` });
const form = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
const MONEY_KEY = /cents|price|catalog|proposal|invoice|job_id|provider_|contact|portal|qty|amount|notes/;

test('the toolkit exists and its home is the app home', () => {
  const tk = findToolkit('concierge');
  assert.equal(tk.app, 'concierge');
  assert.deepEqual(tk.sections.flatMap((s) => s.tools.map((t) => t.slug)), ['home', 'moves', 'refer', 'move', 'referrals', 'referral-new', 'referral', 'requests', 'request']);
  assert.equal(appHome('concierge'), '/concierge/home');
});

test('a workspace without Concierge: locked page 403, 403 JSON, a POST writes nothing, the spec URL is gated too', async () => {
  const w = await world({ plan: 'pro', email: 'pro@concierge.example' });
  const b = browserFor(w);
  let r = await b.get(`/concierge/home?project=${w.realty}`);
  assert.equal(r.statusCode, 403);
  assert.match(r.body, /Concierge is not enabled/);
  r = await b.get(`/concierge/home?format=json&project=${w.realty}`);
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error, 'app_not_enabled');
  assert.equal(r.json().app, 'concierge');
  r = await b.post(`/concierge/refer?project=${w.realty}`, form({ action: 'refer', ...baseMove(w) }));
  assert.equal(r.statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM concierge_moves')).n), 0);
  r = await b.get(`/concierge/moves/new?project=${w.realty}`);
  assert.equal(r.statusCode, 403);
  assert.match(r.body, /Concierge is not enabled/);
  r = await b.get('/concierge');
  assert.equal(r.statusCode, 403);
});

test('internal workspace: home, the spec URL, Refer by POST, each side\'s JSON, the views and the CSV', async () => {
  const w = await world();
  const b = browserFor(w);
  let r = await b.get(`/concierge/home?project=${w.realty}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.match(r.body, /Concierge Home/);
  assert.match(r.body, /Refer a move/);
  r = await b.get(`/concierge/moves/new?project=${w.realty}&contact_id=${w.client.id}`);
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, `/concierge/refer?project=${w.realty}&contact_id=${w.client.id}`);
  r = await b.get(`/concierge/refer?project=${w.realty}&contact_id=${w.client.id}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Pat Placeholder/);
  assert.match(r.body, /Test Property Repair/);
  r = await b.post(`/concierge/refer?project=${w.realty}`, form({ action: 'refer', ...baseMove(w) }));
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const m = /\/concierge\/move\?project=(\d+)&id=(\d+)&saved=refer/.exec(r.headers.location);
  assert.ok(m, r.headers.location);
  const id = Number(m[2]);
  r = await b.get(`/concierge/move?format=json&project=${w.realty}&id=${id}`);
  assert.equal(r.statusCode, 200);
  const ref = r.json().extra;
  assert.equal(ref.side, 'referrer');
  const bad = [...JSON.stringify(ref).matchAll(/"([a-z_]+)":/g)].map((k) => k[1]).filter((k) => MONEY_KEY.test(k));
  assert.deepEqual(bad, [], `referrer JSON carries ${bad.join(', ')}`);
  r = await b.get(`/concierge/move?format=json&project=${w.repair}&id=${id}`);
  assert.equal(r.json().extra.side, 'provider');
  assert.ok(r.json().extra.move.provider_contact_id);
  for (const pid of [w.realty, w.repair]) {
    r = await b.get(`/concierge/move?project=${pid}&id=${id}`);
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /100 Fixture Lane/);
    assert.match(r.body, /Ask for repairs/);
  }
  r = await b.get(`/concierge/move?project=${w.repair}`);
  assert.equal(r.statusCode, 200, 'no id: an empty state, not an error');
  r = await b.post(`/concierge/move?project=${w.realty}`, form({ action: 'file-request', move_id: id, kind: 'single', title: 'Fix the gate latch' }));
  assert.equal(r.statusCode, 302);
  const req = await one('SELECT id FROM concierge_requests WHERE move_id=?', [id]);
  r = await b.get(`/concierge/request?project=${w.repair}&id=${req.id}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Fix the gate latch/);
  assert.match(r.body, /Accept request/);
  r = await b.post(`/concierge/request?project=${w.repair}`, form({ action: 'accept-request', request_id: req.id }));
  assert.equal(r.statusCode, 302);
  assert.ok((await one('SELECT job_id FROM concierge_moves WHERE id=?', [id])).job_id);
  r = await b.get(`/concierge/requests?project=${w.repair}`);
  assert.equal(r.statusCode, 200);
  r = await b.get(`/concierge/moves?format=csv&table=1&project=${w.realty}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-type'], /text\/csv/);
  assert.match(r.body, /100 Fixture Lane/);
  r = await b.get(`/crm/contacts?project=${w.realty}&contact=${w.client.id}`);
  assert.match(r.body, new RegExp(`href="/concierge/refer\\?project=${w.realty}&amp;contact_id=${w.client.id}"|href="/concierge/refer\\?project=${w.realty}&contact_id=${w.client.id}"`), 'Refer this move on the contact');
});

test('permissions: a viewer cannot POST; a role without jobs.edit cannot accept; money stays hidden without money.view', async () => {
  const w = await world();
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const req = await requests.fileRequest(w.referrer, { move_id: id, kind: 'single', title: 'Fix the gate latch' });
  const viewer = await member(w, 'viewer@concierge.example', { role: 'viewer' });
  let r = await browserFor(w, viewer).post(`/concierge/move?project=${w.repair}`, form({ action: 'escalate', move_id: id, revision: 1, reason: 'Waiting' }));
  assert.equal(r.statusCode, 403);
  const looker = await member(w, 'looker@concierge.example', { permissions: ['jobs.view'] });
  r = await browserFor(w, looker).post(`/concierge/request?format=json&project=${w.repair}`, form({ action: 'accept-request', request_id: req.id }));
  assert.equal(r.statusCode, 403);
  assert.match(r.json().error, /jobs\.edit/);
  assert.equal((await one('SELECT status FROM concierge_requests WHERE id=?', [req.id])).status, 'new');
  r = await browserFor(w, looker).get(`/concierge/request?format=json&project=${w.repair}&id=${req.id}`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().extra.templates, undefined);
  assert.equal(r.json().extra.request.proposal_id, null);
  r = await browserFor(w, looker).post(`/concierge/request?format=json&project=${w.repair}`, form({ action: 'make-invoice', request_id: req.id }));
  assert.equal(r.statusCode, 403);
  assert.match(r.json().error, /money\.edit/);
});

test('phone nav: Concierge has four tabs and its own groups; the move and request pages (they need an id) are never a link', () => {
  const nav = mobileNav({ app: 'concierge', apps: new Set(['seo', 'crm', 'field', 'concierge']), currentPath: '/concierge/home' });
  assert.deepEqual(nav.tabs.map((t) => t.href), ['/concierge/home', '/concierge/moves', '/concierge/refer', '/concierge/requests']);
  assert.equal(nav.tabs[0].current, true);
  assert.deepEqual(nav.groups.map((g) => g.title), ['Moves', 'Work']);
  const hrefs = nav.groups.flatMap((g) => g.links.map((l) => l.href));
  assert.ok(!hrefs.includes('/concierge/move') && !hrefs.includes('/concierge/request'));
  assert.deepEqual(mobileNav({ app: 'concierge', apps: new Set(['seo']) }).tabs, [], 'not entitled: no tabs');
});
