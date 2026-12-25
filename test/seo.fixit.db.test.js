// SEO Fix-it register + apply (DB suite, migration 581): sync is idempotent and never clobbers a
// finished row; an apply lands ONLY when the change reads back from the (fake) WordPress — full
// read-back = applied_verified, title-only read-back = applied_unverified with the gap named, a
// definitive refusal = failed and retryable, a lying read-back = uncertain. The WordPress side is
// an in-memory fake behind fixitDeps.fetch; the live round trip against a real wp-json is pinned
// separately in test/saas.wordpress.test.js (local stand-in — the production credential is sealed
// and unreachable from tests).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const fixit = await import('../src/seo/fixit.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { fixit.fixitDeps.fetch = originalFetch; await closePool(); });
beforeEach(async () => { await resetTables(); fixit.fixitDeps.fetch = originalFetch; });
const originalFetch = fixit.fixitDeps.fetch;

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const shape = (o) => ({ id: o.id, status: o.status || 'publish', slug: o.slug, title: { raw: o.title, rendered: o.title }, content: { raw: o.content || '', rendered: o.content || '' }, meta: o.meta || {} });

// An in-memory WordPress: posts/pages with slugs, REST create/update/read by the same routes the
// real wp-json exposes. dropMeta simulates a site that does not register Rank Math meta for REST.
function fakeWp(objects, { dropMeta = false, refuse = false } = {}) {
  const store = new Map(objects.map((o) => [o.id, { meta: {}, ...o }]));
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method || 'GET';
    if (refuse) return jsonRes({ code: 'rest_forbidden', message: 'Sorry, you are not allowed to do that.' }, 403);
    if (method === 'POST' && /\/wp\/v2\/posts$/.test(u.pathname)) {
      const body = JSON.parse(opts.body);
      const id = Math.max(0, ...store.keys()) + 1;
      store.set(id, { id, type: 'posts', slug: `draft-${id}`, title: body.title, content: body.content, status: body.status, meta: {} });
      return jsonRes({ id, status: body.status }, 201);
    }
    const coll = u.pathname.match(/\/wp\/v2\/(posts|pages)$/);
    if (method === 'GET' && coll && u.searchParams.get('slug')) {
      return jsonRes([...store.values()].filter((o) => o.type === coll[1] && o.slug === u.searchParams.get('slug')).map(shape));
    }
    const obj = u.pathname.match(/\/wp\/v2\/(posts|pages)\/(\d+)$/);
    if (obj) {
      const row = store.get(Number(obj[2]));
      if (!row) return jsonRes({ code: 'rest_post_invalid_id', message: 'Invalid post ID.' }, 404);
      if (method === 'GET') return jsonRes(shape(row));
      if (method === 'POST') {
        const body = JSON.parse(opts.body);
        if (body.title !== undefined) row.title = body.title;
        if (body.content !== undefined) row.content = body.content;
        if (body.meta && !dropMeta) row.meta = { ...row.meta, ...body.meta };
        return jsonRes(shape(row));
      }
    }
    return jsonRes({ code: 'rest_no_route', message: 'No route was found.' }, 404);
  };
  return { fetchImpl, store };
}

const CONN = { url: 'https://wp.example.com', username: 'editor', password: 'application-password' };
const titleAction = (page = 'https://brand.example/repair') => ({
  type: 'ctr-rewrite', page, query: 'roof repair',
  title: 'Rewrite the title/meta for /repair',
  fix: { kind: 'title-meta-draft', currentTitle: 'Repair', currentMeta: null, draftTitles: ['Roof Repair | Brand'], draftMeta: 'Roof repair, done right.' },
});
const linksAction = () => ({
  type: 'internal-links', page: 'https://brand.example/repair', query: 'roof repair',
  title: 'Add internal links to /repair — it has none',
  fix: { kind: 'internal-link-insertions', draft: 'On https://brand.example/gutters: link to https://brand.example/repair with anchor "roof repair".' },
});
const briefAction = () => ({
  type: 'striking-distance', page: 'https://brand.example/repair', query: 'roof repair',
  title: 'Push "roof repair" toward the top 3',
  fix: { kind: 'content-brief', draft: 'Target query: roof repair\nAdd a section that answers it directly.' },
});
const consolidationAction = () => ({
  type: 'cannibalization', page: 'https://brand.example/repair', query: 'roof repair',
  title: '"roof repair" is split across 2 pages',
  fix: { kind: 'consolidation-plan', draft: 'Keep https://brand.example/repair as the page for "roof repair".' },
});

test('sync: registers the queue once, executable vs draft-only, and never clobbers a finished row', async () => {
  const t = await tenant('sync@example.com');
  const actions = [titleAction(), consolidationAction()];
  const items = await fixit.syncFixActions(t.workspaceId, t.projectId, actions, t.userId);
  assert.equal(items.length, 2);
  assert.equal(items[0].row.state, 'proposed');
  assert.equal(items[1].row.state, 'draft_only');
  assert.match(items[1].row.detail, /redirect/);
  await fixit.syncFixActions(t.workspaceId, t.projectId, actions, t.userId);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM seo_fix_actions WHERE workspace_id=?', [t.workspaceId])).n), 2, 'sync is idempotent');
  // Finish the title row, then re-sync with a changed draft title in the queue: the finished row stands.
  await q("UPDATE seo_fix_actions SET state='applied_verified', detail='done' WHERE id=?", [items[0].row.id]);
  const again = await fixit.syncFixActions(t.workspaceId, t.projectId, actions, t.userId);
  const finished = again.find((i) => i.fp === items[0].fp);
  assert.equal(finished.row.state, 'applied_verified');
  assert.equal(finished.row.detail, 'done');
});

test('apply title/meta: verified only when title AND meta read back', async () => {
  const t = await tenant('tm@example.com');
  const wp = fakeWp([{ id: 5, type: 'pages', slug: 'repair', title: 'Repair', content: '<p>x</p>' }]);
  fixit.fixitDeps.fetch = wp.fetchImpl;
  const [item] = await fixit.syncFixActions(t.workspaceId, t.projectId, [titleAction()], t.userId);
  const r = await fixit.applyFixAction({ workspaceId: t.workspaceId, projectId: t.projectId, fp: item.fp, connection: CONN, userId: t.userId });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.state, 'applied_verified');
  const row = await fixit.getFixAction(t.workspaceId, t.projectId, item.fp);
  assert.equal(row.external_id, '5');
  assert.equal(wp.store.get(5).title, 'Roof Repair | Brand');
  assert.equal(wp.store.get(5).meta.rank_math_description, 'Roof repair, done right.');
  const again = await fixit.applyFixAction({ workspaceId: t.workspaceId, projectId: t.projectId, fp: item.fp, connection: CONN, userId: t.userId });
  assert.equal(again.ok, false);
  assert.match(again.message, /Already done/);
});

test('apply title/meta: when the site hides Rank Math meta, the item stays open as partly applied', async () => {
  const t = await tenant('tmmeta@example.com');
  const wp = fakeWp([{ id: 5, type: 'pages', slug: 'repair', title: 'Repair', content: '' }], { dropMeta: true });
  fixit.fixitDeps.fetch = wp.fetchImpl;
  const [item] = await fixit.syncFixActions(t.workspaceId, t.projectId, [titleAction()], t.userId);
  const r = await fixit.applyFixAction({ workspaceId: t.workspaceId, projectId: t.projectId, fp: item.fp, connection: CONN, userId: t.userId });
  assert.equal(r.ok, false);
  assert.equal(r.state, 'applied_unverified');
  assert.match(r.message, /meta description did not read back/);
  assert.equal(wp.store.get(5).title, 'Roof Repair | Brand', 'the title itself did land');
});

test('apply title/meta: a missing page fails definitively and the retry works after the page exists', async () => {
  const t = await tenant('tmmiss@example.com');
  const wp = fakeWp([]);
  fixit.fixitDeps.fetch = wp.fetchImpl;
  const [item] = await fixit.syncFixActions(t.workspaceId, t.projectId, [titleAction()], t.userId);
  const r1 = await fixit.applyFixAction({ workspaceId: t.workspaceId, projectId: t.projectId, fp: item.fp, connection: CONN, userId: t.userId });
  assert.equal(r1.state, 'failed');
  assert.match(r1.message, /No WordPress post or page with slug "repair"/);
  wp.store.set(5, { id: 5, type: 'pages', slug: 'repair', title: 'Repair', content: '', meta: {} });
  const r2 = await fixit.applyFixAction({ workspaceId: t.workspaceId, projectId: t.projectId, fp: item.fp, connection: CONN, userId: t.userId });
  assert.equal(r2.state, 'applied_verified', r2.message);
});

test('apply title/meta: a read-back that still shows the old title is unconfirmed, never done', async () => {
  const t = await tenant('tmlie@example.com');
  const wp = fakeWp([{ id: 5, type: 'pages', slug: 'repair', title: 'Repair', content: '' }]);
  const honest = wp.fetchImpl;
  fixit.fixitDeps.fetch = async (url, opts = {}) => {
    const res = await honest(url, opts);
    if ((opts.method || 'GET') === 'GET' && /\/posts\/5\?|\/pages\/5\?/.test(url)) {
      const body = await res.json();
      // The read-back shows the OLD title in both places a title can live (core + Rank Math
      // meta): the update truly did not take, so the apply must stay unconfirmed.
      return jsonRes({ ...body, title: { raw: 'Repair', rendered: 'Repair' }, meta: { ...(body.meta || {}), rank_math_title: 'Repair' } });
    }
    return res;
  };
  const [item] = await fixit.syncFixActions(t.workspaceId, t.projectId, [titleAction()], t.userId);
  const r = await fixit.applyFixAction({ workspaceId: t.workspaceId, projectId: t.projectId, fp: item.fp, connection: CONN, userId: t.userId });
  assert.equal(r.state, 'uncertain');
  assert.match(r.message, /could not be confirmed/);
});

test('apply internal links: the donor page gains the link and it reads back', async () => {
  const t = await tenant('links@example.com');
  const wp = fakeWp([{ id: 8, type: 'pages', slug: 'gutters', title: 'Gutters', content: '<p>All about gutters.</p>' }]);
  fixit.fixitDeps.fetch = wp.fetchImpl;
  const [item] = await fixit.syncFixActions(t.workspaceId, t.projectId, [linksAction()], t.userId);
  const r = await fixit.applyFixAction({ workspaceId: t.workspaceId, projectId: t.projectId, fp: item.fp, connection: CONN, userId: t.userId });
  assert.equal(r.state, 'applied_verified', r.message);
  assert.match(wp.store.get(8).content, /<a href="https:\/\/brand\.example\/repair">roof repair<\/a>/);
});

test('apply content brief: delivered as a verified WordPress draft, never published', async () => {
  const t = await tenant('brief@example.com');
  const wp = fakeWp([]);
  fixit.fixitDeps.fetch = wp.fetchImpl;
  const [item] = await fixit.syncFixActions(t.workspaceId, t.projectId, [briefAction()], t.userId);
  const r = await fixit.applyFixAction({ workspaceId: t.workspaceId, projectId: t.projectId, fp: item.fp, connection: CONN, userId: t.userId });
  assert.equal(r.state, 'applied_verified', r.message);
  const created = [...wp.store.values()][0];
  assert.equal(created.status, 'draft');
  assert.match(created.content, /Target query: roof repair/);
  const row = await fixit.getFixAction(t.workspaceId, t.projectId, item.fp);
  assert.equal(row.external_id, String(created.id));
  assert.match(row.detail, /nothing was published/);
});

test('apply: a WordPress refusal is failed with the real reason; draft-only and no-connection applies refuse honestly', async () => {
  const t = await tenant('refuse@example.com');
  const wp = fakeWp([], { refuse: true });
  fixit.fixitDeps.fetch = wp.fetchImpl;
  const [brief, cons] = await fixit.syncFixActions(t.workspaceId, t.projectId, [briefAction(), consolidationAction()], t.userId);
  const r = await fixit.applyFixAction({ workspaceId: t.workspaceId, projectId: t.projectId, fp: brief.fp, connection: CONN, userId: t.userId });
  assert.equal(r.state, 'failed');
  assert.match(r.message, /rest_forbidden/);
  const d = await fixit.applyFixAction({ workspaceId: t.workspaceId, projectId: t.projectId, fp: cons.fp, connection: CONN, userId: t.userId });
  assert.equal(d.ok, false);
  assert.match(d.message, /Draft only/);
  const [tm] = await fixit.syncFixActions(t.workspaceId, t.projectId, [titleAction()], t.userId);
  const nc = await fixit.applyFixAction({ workspaceId: t.workspaceId, projectId: t.projectId, fp: tm.fp, connection: null, userId: t.userId });
  assert.equal(nc.ok, false);
  assert.match(nc.message, /not connected/);
  assert.equal((await fixit.getFixAction(t.workspaceId, t.projectId, tm.fp)).state, 'proposed', 'no state change without a connection');
});

test('isolation: another workspace cannot see or apply these rows', async () => {
  const a = await tenant('isoa@example.com');
  const b = await tenant('isob@example.com');
  const [item] = await fixit.syncFixActions(a.workspaceId, a.projectId, [briefAction()], a.userId);
  assert.equal(await fixit.getFixAction(b.workspaceId, b.projectId, item.fp), null);
  const r = await fixit.applyFixAction({ workspaceId: b.workspaceId, projectId: b.projectId, fp: item.fp, connection: CONN, userId: b.userId });
  assert.equal(r.ok, false);
  assert.match(r.message, /no longer in the queue/);
});
