// test/r11-crm.reviews.test.js — r11 CRM track (2026-10-05), BQ-12: review monitoring beyond Google. Facebook through
// the existing Page connector (explicit owner sync, free Graph read, never posts), Yelp as a clear "not connected" state
// plus the CSV import (no scraping), and one list on /crm/reputation with a source filter. Fixture names are fake; the
// Graph API is a stub (no network).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const rep = await import('../src/crm/reputation.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/reputation?format=json&project=${projectId}${extra}`;
  const read = async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (payload) => b.post(url(), payload);
  return { b, read, act, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS crm reviews' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'crm-reviews.example']);
  return { workspaceId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
function graphStub(pages) {
  const calls = [];
  const http = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization });
    const page = pages[calls.length - 1] || { data: [] };
    return { ok: true, status: 200, json: async () => page };
  };
  return { http, calls };
}

test('BQ-12: Facebook not connected and Yelp not connected are clear states; sync refuses without a credential', async () => {
  const t = await tenant();
  const status = await rep.sourceStatus(t.scope, { meta: null });
  const by = Object.fromEntries(status.map(s => [s.key, s]));
  assert.equal(by.google.connected, true);
  assert.equal(by.facebook.connected, false); assert.match(by.facebook.how, /Not connected/); assert.match(by.facebook.how, /CSV/);
  assert.equal(by.yelp.connected, false); assert.match(by.yelp.how, /no Yelp connector and does not scrape/);
  await assert.rejects(rep.syncFacebook(t.scope, { connection: null }), (e) => { assert.equal(e.statusCode, 409); assert.match(e.message, /not connected/); return true; });
  // Through the page (a non-internal test workspace has no operator credential): 409 and nothing stored.
  const r = await t.act({ action: 'sync-facebook' });
  assert.equal(r.statusCode, 409, r.body);
  const html = await t.b.get(`/crm/reputation?project=${t.projectId}&tab=reviews`);
  assert.match(html.body, /Review sources/); assert.match(html.body, /Not connected/);
  assert.doesNotMatch(html.body, /Sync Facebook<\/button>/, 'no sync button when Facebook is not connected');
  // A member cannot run the sync at all.
  const m = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'm@example.com', hashPassword('longenough123'), 'member']);
  assert.equal((await client(m.insertId, t.workspaceId, t.projectId).act({ action: 'sync-facebook' })).statusCode, 403);
});

test('BQ-12: Facebook sync stores Page recommendations once (positive 5, negative 1), never overwrites; unified list filters by source', async () => {
  const t = await tenant();
  const stub = graphStub([
    { data: [
      { created_time: '2026-09-30T14:00:00+0000', recommendation_type: 'positive', review_text: 'Great crew, fast repair.', reviewer: { name: 'Quinn Quarry' }, open_graph_story: { id: 'og-1' } },
      { created_time: '2026-09-20T10:00:00+0000', recommendation_type: 'negative', review_text: 'Late to the appointment.' },
    ], paging: { next: 'https://graph.facebook.com/v21.0/123/ratings?after=x' } },
    { data: [{ created_time: '2026-08-01T10:00:00+0000', rating: 4, review_text: 'Old star rating', reviewer: { name: 'Sam Star' }, open_graph_story: { id: 'og-3' } }] },
  ]);
  const conn = { token: 'test-page-token', pageId: '123' };
  const first = await rep.syncFacebook(t.scope, { connection: conn, http: stub.http });
  assert.deepEqual(first, { fetched: 3, created: 3, duplicate: 0, changed: 0 });
  assert.match(stub.calls[0].url, /^https:\/\/graph\.facebook\.com\/v21\.0\/123\/ratings\?/);
  assert.equal(stub.calls[0].auth, 'Bearer test-page-token', 'token goes in the header, never the URL');
  assert.ok(!stub.calls[0].url.includes('test-page-token'));
  const rows = await q("SELECT author, rating, body, source FROM crm_reviews WHERE source='facebook' ORDER BY reviewed_at DESC");
  assert.deepEqual(rows.map(r => [r.author, r.rating]), [['Quinn Quarry', 5], ['Facebook user', 1], ['Sam Star', 4]]);
  // Re-sync: unchanged rows skipped; a changed text is counted, not overwritten.
  const again = graphStub([{ data: [
    { created_time: '2026-09-30T14:00:00+0000', recommendation_type: 'positive', review_text: 'Edited on Facebook', reviewer: { name: 'Quinn Quarry' }, open_graph_story: { id: 'og-1' } },
    { created_time: '2026-08-01T10:00:00+0000', rating: 4, review_text: 'Old star rating', reviewer: { name: 'Sam Star' }, open_graph_story: { id: 'og-3' } },
  ] }]);
  assert.deepEqual(await rep.syncFacebook(t.scope, { connection: conn, http: again.http }), { fetched: 2, created: 0, duplicate: 1, changed: 1 });
  assert.equal((await q("SELECT body FROM crm_reviews WHERE external_id='og-1'"))[0].body, 'Great crew, fast repair.');

  // Yelp by CSV, Google from Local > Review Management (table reviews), all in one list.
  const imp = await t.act({ action: 'import', csv: 'author,rating,body,reviewed_at,source,external_id\nYara Yelp,5,Fixed our flashing,2026-09-25,yelp,y-1' });
  assert.equal(imp.statusCode, 200, imp.body);
  await q('INSERT INTO reviews (project_id, review_id, author, rating, text, review_time, owner_answer) VALUES (?,?,?,?,?,?,?)', [t.projectId, 'g-1', 'Gina Google', 4.0, 'Solid work', '2026-09-28 12:00:00', null]);
  const all = await t.read('&tab=reviews');
  const sources = all.extra.reviews.map(r => r.source);
  for (const s of ['facebook', 'yelp', 'google']) assert.ok(sources.includes(s), s);
  assert.equal(all.extra.reviews.length, 5);
  const g = all.extra.reviews.find(r => r.source === 'google');
  assert.equal(g.external, true); assert.equal(g.id, null); assert.equal(g.rating, 4);
  const yelpOnly = await t.read('&tab=reviews&source=yelp');
  assert.deepEqual(yelpOnly.extra.reviews.map(r => r.author), ['Yara Yelp']);
  assert.deepEqual((await t.read('&tab=reviews&source=google')).extra.reviews.map(r => r.author), ['Gina Google']);
  assert.equal((await t.read('&tab=reviews&source=facebook')).extra.reviews.length, 3);
  const st = Object.fromEntries((await t.read('&tab=reviews')).extra.sources.map(s => [s.key, s.count]));
  assert.deepEqual([st.google, st.facebook, st.yelp], [1, 3, 1]);
  // HTML: source filter chips; the Google row links to Local for replies and has no reply form.
  const html = await t.b.get(`/crm/reputation?project=${t.projectId}&tab=reviews`);
  assert.match(html.body, /crm-source-filter/); assert.match(html.body, /tab=reviews&amp;source=yelp|tab=reviews&source=yelp/);
  assert.match(html.body, /Reply on <a href="\/local\/reviews\?project=\d+">Local/);
  // Widgets tab still lists only rows recorded here.
  assert.equal((await t.read('&tab=widgets')).extra.reviews.length, 4);
});
