import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';

const { buildLaunchSite, saveLaunchSite } = await import('../src/sites/launch-draft.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { getSite, getPage, savePageContent } = await import('../src/sites/store.js');

const brief = {
  name: 'Río & Stone', idea: 'Garden care', area: 'Tampa', audience: 'local homeowners',
  services: ['Mulching', 'Tree pruning', 'Seasonal planting'], promise: 'Care for native gardens',
  headline: 'Grow a garden you love', about: 'We garden with native plants.',
  email: 'hello+garden@example.com', phone: '+1 (202) 555-0176', primary: '#236246',
  contact: 'Include your zip code.', head_code: '<script>bad()</script>',
};
let app;
before(async () => {
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });
async function tenant(email, plan = 'pro') {
  const s = await createWorkspaceWithOwner({ plan, email, password: 'localtestonly', workspaceName: 'Gardens' });
  const p = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [s.workspaceId, 'Gardens', 'garden.example']);
  return { ...s, projectId: p.insertId };
}
const elements = (p) => p.sections.flatMap(s => s.columns.flatMap(c => c.elements));

test('four linked, accessible launch pages with distinct search descriptions and contact actions', () => {
  const draft = buildLaunchSite(brief);
  assert.deepEqual(draft, buildLaunchSite(brief));
  assert.deepEqual(draft.pages.map(p => p.slug), ['home', 'services', 'about', 'contact']);
  assert.deepEqual(draft.nav.map(n => n.href), draft.pages.map(p => 'page:' + p.slug));
  assert.equal(draft.settings.business.name, brief.name);
  assert.equal(draft.settings.theme.primary, brief.primary);
  assert.equal(new Set(draft.pages.map(p => p.description)).size, 4);
  for (const p of draft.pages) {
    assert.equal(elements(p).filter(e => e.type === 'heading' && e.level === 1).length, 1);
    assert.ok(p.title.length <= 120 && p.description.length <= 160);
    assert.ok(elements(p).every(e => ['heading','text','button'].includes(e.type)));
  }
  const links = elements(draft.pages[3]).map(e => e.href);
  assert.ok(links.includes('mailto:' + brief.email));
  assert.ok(links.includes('tel:+12025550176'));
  const json = JSON.stringify(draft);
  for (const token of [brief.headline, brief.about, brief.contact, brief.audience, brief.promise, ...brief.services]) assert.ok(json.includes(token));
  assert.doesNotMatch(json, /<script>/);
});

test('reject markup, control tokens, unsafe destinations and malformed briefs before saving', () => {
  for (const fields of [
    { name: '' }, { phone: '0123?bad=1' }, { email: 'hello@example.com?cc=x' },
    { area: '{{query.note}}' }, { about: '<svg onload=alert()>' }, { services: ['[buy](https://evil.example)'] },
    { primary: 'red; color:black' }, { headline: { type: 'html' } },
  ]) assert.throws(() => buildLaunchSite({ ...brief, ...fields }), { statusCode: 400 });
  const sparse = buildLaunchSite({ name: '花園', idea: 'Gardening' });
  assert.doesNotMatch(JSON.stringify(sparse), /undefined|mailto:|tel:|lorem ipsum/i);
});

test('create isolated editable drafts in the existing Sites editor, with no publication', async () => {
  const scope = await tenant('draft-owner@example.com');
  const first = await saveLaunchSite(scope, brief);
  const next = await saveLaunchSite(scope, { ...brief, headline: 'A second edition' });
  assert.notEqual(first.id, next.id);
  assert.notEqual(first.slug, next.slug);
  const site = await getSite(scope, first.id);
  assert.equal(site.status, 'draft');
  assert.equal(site.published_at, null);
  assert.equal(site.pages.length, 4);
  for (const p of site.pages) {
    const page = await getPage(scope, p.id);
    assert.equal(p.live, false);
    assert.equal(page.content.seo.title, p.title);
    assert.ok(page.content.seo.description);
    assert.ok(elements(page.content).length);
  }
  const home = await getPage(scope, site.pages[0].id);
  assert.equal(elements(home.content)[0].text, brief.headline);
  const session = signSession({ uid: scope.userId, wid: scope.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const edit = await app.inject({ url: first.href, headers: { cookie: 'rh_session=' + session } });
  assert.equal(edit.statusCode, 200);
  assert.match(edit.body, /Grow a garden you love/);
  elements(home.content)[0].text = 'Native gardens';
  await savePageContent(scope, { page_id: home.id, revision: home.revision, content: home.content });
  assert.equal(elements((await getPage(scope, home.id)).content)[0].text, 'Native gardens');
  assert.equal((await app.inject({ url: '/site/' + first.slug })).statusCode, 404);
});

test('cross-workspace project, stale membership and inactive CRM fail before any rows are created', async () => {
  const a = await tenant('own@example.com');
  const b = await tenant('other@example.com', 'free');
  await assert.rejects(saveLaunchSite({ ...a, projectId: b.projectId }, brief), { statusCode: 404 });
  await assert.rejects(saveLaunchSite({ ...a, userId: b.userId, admin: true }, brief), { statusCode: 403 });
  await assert.rejects(saveLaunchSite(b, brief), { statusCode: 403 });
  await q("UPDATE users SET role='viewer' WHERE id=?", [a.userId]);
  await assert.rejects(saveLaunchSite({ ...a, admin: true }, brief), { statusCode: 403 });
  await q("UPDATE users SET role='owner' WHERE id=?", [a.userId]);
  await q("UPDATE workspace_apps SET status='canceled' WHERE workspace_id=? AND app='crm'", [a.workspaceId]);
  await assert.rejects(saveLaunchSite(a, brief), { statusCode: 403 });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM site_sites WHERE workspace_id IN (?,?)', [a.workspaceId,b.workspaceId])).n), 0);
});

test('caller transaction rolls the entire site and its pages back together', async () => {
  const { txRetry } = await import('../src/crm/store.js');
  const scope = await tenant('rollback@example.com');
  await assert.rejects(txRetry(async db => {
    const { id } = await saveLaunchSite(scope, brief, db);
    assert.equal(Number((await db.get('SELECT COUNT(*) n FROM site_pages WHERE site_id=?', [id])).n), 4);
    throw new Error('undo launch');
  }), /undo launch/);
  for (const table of ['site_sites', 'site_pages']) {
    assert.equal(Number((await one(`SELECT COUNT(*) n FROM ${table} WHERE workspace_id=?`, [scope.workspaceId])).n), 0);
  }
});

test('preserve selected launch search copy on the home page and in site defaults', () => {
  const title = 'Garden care | Tampa';
  const description = 'Grow native plants. '.repeat(12).trim();
  const site = buildLaunchSite({ ...brief, title, description });
  assert.equal(site.pages[0].title, title);
  assert.equal(site.pages[0].description, description);
  assert.equal(site.settings.seo.description, description);
  assert.throws(() => buildLaunchSite({ ...brief, title: 'x'.repeat(111) }), { statusCode: 400 });
  assert.throws(() => buildLaunchSite({ ...brief, description: 'x'.repeat(251) }), { statusCode: 400 });
});
