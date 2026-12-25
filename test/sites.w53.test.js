// GHL parity W5.3 (site and funnel builder tools) against the real app and the test database: nested paths, version history and auto-save,
// saved elements, uploaded fonts, the pageview trigger, and the public page features. Every new read and write is checked from another
// workspace and from another project of the same workspace. Needs the test database. The pure rules are in sites.w53.pure.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const S = await import('../src/sites/store.js');
const W = await import('../src/sites/w53.js');
const { createContactTx } = await import('../src/crm/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130 Safari/537.36 TestBrowser' };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId);
  const mk = (uid, pid, role = 'owner') => {
    const b = createBrowser(app, { cookie: `rh_session=${session(uid, workspaceId)}` });
    const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${pid}${extra}`;
    return {
      b, uid, workspaceId, projectId: pid, scope: { workspaceId, projectId: pid, userId: uid, admin: role === 'owner' },
      read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
      act: (tool, payload) => b.post(url(tool), payload),
      must: async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
    };
  };
  const owner = mk(userId, projectId);
  const addUser = async (role) => mk(Number((await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${role}-${randomUUID().slice(0, 6)}@example.com`, 'x', role, role])).insertId), projectId, role);
  const secondProject = async () => mk(userId, Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Other brand', `other-${randomUUID().slice(0, 6)}.example`])).insertId));
  return { ...owner, addUser, secondProject };
}
const anon = () => createBrowser(app);
const pub = (path, headers = {}) => anon().get(path, { ...UA, ...headers });
const mkSite = async (a, kind = 'website', name = 'Roof site') => { const r = await a.must('sites', { action: 'create-site', kind, name, template_key: 'blank-website' }); return { id: r.id, slug: r.slug, pages: (await S.getSite(a.scope, r.id)).pages }; };
const publish = (a, s) => a.must('sites', { action: 'publish-site', site_id: s.id });
const body = (elements, extra = {}) => JSON.stringify({ sections: [{ columns: [{ span: 12, elements }] }], ...extra });
const setContent = (a, pageId, elements, extra = {}) => a.must('site-builder', { action: 'save-page', page_id: pageId, content: body(elements, extra) });
const heading = (text) => ({ type: 'heading', text, level: 1 });
const woff2 = (n = 64) => Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(n, 1)]).toString('base64');

test('D-A4-003 nested paths: a page can live at services/roofing, is served and listed, and cannot sit under a site route', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await mkSite(a);
  const pg = await a.must('sites', { action: 'create-page', site_id: s.id, title: 'Roofing', slug: 'Services/Roofing' });
  assert.equal(pg.slug, 'services/roofing');
  await setContent(a, pg.id, [heading('Roof repair')]);
  const bad = await a.act('sites', { action: 'create-page', site_id: s.id, title: 'Sneaky', slug: 'blog/sneaky' });
  assert.equal(bad.statusCode, 400); assert.match(bad.json().error || bad.body, /used by the site itself/);
  assert.equal((await a.act('sites', { action: 'create-page', site_id: s.id, title: 'Deep', slug: 'a/b/c/d' })).statusCode, 400);
  assert.equal((await pub(`/site/${s.slug}/services/roofing`)).statusCode, 404, 'a draft site shows nothing');
  await publish(a, s);
  const r = await pub(`/site/${s.slug}/services/roofing`);
  assert.equal(r.statusCode, 200); assert.match(r.body, /Roof repair/);
  assert.equal((await pub(`/site/${s.slug}/services/missing`)).statusCode, 404);
  assert.equal((await pub(`/site/${s.slug}/services`)).statusCode, 404, 'the parent is not a page just because a child is');
  assert.match((await pub(`/site/${s.slug}/sitemap.xml`)).body, /<loc>[^<]*\/services\/roofing<\/loc>/);
  await a.must('sites', { action: 'update-page', page_id: pg.id, slug: 'services/roofing/repair' });
  assert.equal((await pub(`/site/${s.slug}/services/roofing/repair`)).statusCode, 200);
  assert.equal((await pub(`/site/${s.slug}/services/roofing`)).statusCode, 404, 'the old address is gone');
});

test('D-A4-001 version history: each changed save keeps the version it replaced, restore brings it back and is itself undoable, and nobody else can see or use it', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com'); const a2 = await a.secondProject();
  const s = await mkSite(a); const pid = s.pages[0].id;
  await setContent(a, pid, [heading('Version one')]);
  await setContent(a, pid, [heading('Version two')]);
  await setContent(a, pid, [heading('Version three')]);
  const list = await W.listVersions(a.scope, pid);
  assert.ok(list.length >= 3, 'the template, one and two are all kept');
  const rows = await q('SELECT id, content FROM site_page_versions WHERE page_id=? ORDER BY id', [pid]);
  const v1 = rows.find((r) => r.content.includes('Version one'));
  assert.ok(v1, 'the first version is in the history');
  // another workspace and another project of this workspace cannot list or restore
  await assert.rejects(() => W.listVersions(b.scope, pid), /not found/i);
  await assert.rejects(() => W.listVersions(a2.scope, pid), /not found/i);
  const foreign = await b.act('site-builder', { action: 'restore-version', page_id: pid, version_id: v1.id });
  assert.equal(foreign.statusCode, 404);
  assert.equal((await a2.act('site-builder', { action: 'restore-version', page_id: pid, version_id: v1.id })).statusCode, 404);
  // a version id of this page cannot be used on another page of the same site
  const other = await a.must('sites', { action: 'create-page', site_id: s.id, title: 'Other' });
  assert.equal((await a.act('site-builder', { action: 'restore-version', page_id: other.id, version_id: v1.id })).statusCode, 404);
  // restore
  const before_ = await one('SELECT revision FROM site_pages WHERE id=?', [pid]);
  await a.must('site-builder', { action: 'restore-version', page_id: pid, version_id: v1.id });
  const page = await one('SELECT content, revision FROM site_pages WHERE id=?', [pid]);
  assert.match(page.content, /Version one/); assert.equal(Number(page.revision), Number(before_.revision) + 1);
  const kept = await q("SELECT content, kind FROM site_page_versions WHERE page_id=? AND kind='restore'", [pid]);
  assert.equal(kept.length, 1); assert.match(kept[0].content, /Version three/, 'the draft that was replaced is kept, so the restore can be undone');
  await a.must('site-builder', { action: 'restore-version', page_id: pid, version_id: (await one("SELECT id FROM site_page_versions WHERE page_id=? AND kind='restore'", [pid])).id });
  assert.match((await one('SELECT content FROM site_pages WHERE id=?', [pid])).content, /Version three/);
  // the live page is untouched by any of it
  assert.equal((await one('SELECT published_content FROM site_pages WHERE id=?', [pid])).published_content, null);
  // the page screen lists the versions
  const screen = await a.read('site-builder', `&page=${pid}`);
  assert.ok(screen.extra.versions.length >= 4);
});

test('D-A4-001 auto-save: its own slot, one per page, the draft and its revision do not move, and it can be restored', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const s = await mkSite(a); const pid = s.pages[0].id;
  await setContent(a, pid, [heading('Saved draft')]);
  const rev = (await one('SELECT revision FROM site_pages WHERE id=?', [pid])).revision;
  await a.must('site-builder', { action: 'autosave-page', page_id: pid, content: body([heading('Typed but not saved')]) });
  await a.must('site-builder', { action: 'autosave-page', page_id: pid, content: body([heading('Typed a bit more')]) });
  const page = await one('SELECT content, revision FROM site_pages WHERE id=?', [pid]);
  assert.match(page.content, /Saved draft/); assert.equal(page.revision, rev, 'auto-save does not touch the draft');
  const slots = await q("SELECT content FROM site_page_versions WHERE page_id=? AND kind='auto'", [pid]);
  assert.equal(slots.length, 1, 'one slot per page'); assert.match(slots[0].content, /Typed a bit more/);
  assert.equal((await b.act('site-builder', { action: 'autosave-page', page_id: pid, content: body([heading('Hijack')]) })).statusCode, 404);
  assert.equal((await a.act('site-builder', { action: 'autosave-page', page_id: pid, content: '{broken' })).statusCode, 400);
  await a.must('site-builder', { action: 'restore-version', page_id: pid, version_id: (await one("SELECT id FROM site_page_versions WHERE page_id=? AND kind='auto'", [pid])).id });
  assert.match((await one('SELECT content FROM site_pages WHERE id=?', [pid])).content, /Typed a bit more/);
});

test('D-A4-001 history is capped at 50 saves per page, a member can restore but cannot change the tracking code by doing it', async () => {
  const a = await tenant('owner-a@example.com'); const member = await a.addUser('member');
  const s = await mkSite(a); const pid = s.pages[0].id;
  await a.must('site-builder', { action: 'save-page', page_id: pid, content: body([heading('With code')], { head_code: '<script>owner()</script>' }) });
  await setContent(a, pid, [heading('Changed')], { head_code: '<script>owner2()</script>' });
  const old = await one("SELECT id FROM site_page_versions WHERE page_id=? AND kind='save' ORDER BY id DESC LIMIT 1", [pid]);
  await member.must('site-builder', { action: 'restore-version', page_id: pid, version_id: old.id });
  const c = JSON.parse((await one('SELECT content FROM site_pages WHERE id=?', [pid])).content);
  assert.equal(c.head_code, '<script>owner2()</script>', 'the member\'s restore keeps the current tracking code');
  assert.equal(c.sections[0].columns[0].elements[0].text, 'With code');
  for (let i = 0; i < 55; i++) await S.savePageContent(a.scope, { page_id: pid, content: { sections: [{ columns: [{ span: 12, elements: [heading(`Round ${i}`)] }] }], head_code: '<script>owner2()</script>' } });
  const n = Number((await one("SELECT COUNT(*) n FROM site_page_versions WHERE page_id=? AND kind<>'auto'", [pid])).n);
  assert.equal(n, 50);
  assert.equal((await W.listVersions(a.scope, pid)).length, 50);
});

test('D-A4-009 saved elements: save one, add a copy with new ids; another workspace and another project see only what is theirs, workspace-wide ones are shared inside the workspace only', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com'); const a2 = await a.secondProject();
  const s = await mkSite(a); const pid = s.pages[0].id;
  await setContent(a, pid, [{ id: 'aaaaaaa1', type: 'button', label: 'Call now', href: 'tel:+18595550100' }, { id: 'aaaaaaa2', type: 'counter', value: 12, label: 'Roofs' }]);
  const saved = await a.must('site-builder', { action: 'save-element', page_id: pid, element_id: 'aaaaaaa1', name: 'Call button' });
  const wide = await a.must('site-builder', { action: 'save-element', page_id: pid, element_id: 'aaaaaaa2', name: 'Counter', workspace_wide: '1' });
  assert.deepEqual((await W.listSavedElements(a.scope)).map((x) => x.name).sort(), ['Call button', 'Counter']);
  assert.deepEqual((await W.listSavedElements(a2.scope)).map((x) => x.name), ['Counter'], 'another project sees only the workspace-wide one');
  assert.deepEqual(await W.listSavedElements(b.scope), [], 'another workspace sees nothing');
  assert.equal((await b.act('site-builder', { action: 'insert-element', page_id: pid, saved_id: saved.id })).statusCode, 404);
  const s2 = await mkSite(a2, 'website', 'Second brand');
  assert.equal((await a2.act('site-builder', { action: 'insert-element', page_id: s2.pages[0].id, saved_id: saved.id })).statusCode, 404, 'a project-only element is not usable from another project');
  await a2.must('site-builder', { action: 'insert-element', page_id: s2.pages[0].id, saved_id: wide.id });
  const added = JSON.parse((await one('SELECT content FROM site_pages WHERE id=?', [s2.pages[0].id])).content).sections.flatMap((x) => x.columns.flatMap((c) => c.elements));
  assert.ok(added.some((e) => e.type === 'counter' && e.value === 12) && added.every((e) => e.id !== 'aaaaaaa2'), 'a copy with a new id');
  await a.must('site-builder', { action: 'insert-element', page_id: pid, saved_id: saved.id });
  assert.equal(JSON.parse((await one('SELECT content FROM site_pages WHERE id=?', [pid])).content).sections.length, 2);
  // the element to save must be on the caller's own page
  assert.equal((await b.act('site-builder', { action: 'save-element', page_id: pid, element_id: 'aaaaaaa1', name: 'Steal' })).statusCode, 404);
  // only the project that made it can remove it
  assert.equal((await a2.act('site-builder', { action: 'delete-element', saved_id: wide.id })).statusCode, 404);
  await a.must('site-builder', { action: 'delete-element', saved_id: wide.id });
  assert.deepEqual(await W.listSavedElements(a2.scope), []);
  // a show or hide button cannot be saved alone
  await setContent(a, pid, [{ id: 'bbbbbbb1', type: 'heading', text: 'Target' }, { id: 'bbbbbbb2', type: 'button', label: 'Toggle', action: 'toggle', toggle_targets: 'bbbbbbb1' }]);
  const t = await a.act('site-builder', { action: 'save-element', page_id: pid, element_id: 'bbbbbbb2', name: 'Toggle' });
  assert.equal(t.statusCode, 400); assert.match(t.json().error || t.body, /one page/);
});

test('D-A4-012 fonts: only real font files, a plain name, bounded size, served with a safe type, and only from their own site', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com'); const a2 = await a.secondProject();
  const s = await mkSite(a); const s2 = await mkSite(a, 'website', 'Sibling');
  const up = await a.must('sites', { action: 'upload-font', site_id: s.id, name: 'Brand Sans', data: `data:font/woff2;base64,${woff2()}` });
  assert.equal(up.ext, 'woff2');
  const settings = JSON.parse((await one('SELECT settings FROM site_sites WHERE id=?', [s.id])).settings);
  assert.deepEqual(settings.fonts, [{ name: 'Brand Sans', id: String(up.id), ext: 'woff2' }]);
  // refused: html pretending to be a font, wrong names, too big, duplicates, another workspace or project
  const html = Buffer.from('<html><script>alert(1)</script></html>' + ' '.repeat(40)).toString('base64');
  const r1 = await a.act('sites', { action: 'upload-font', site_id: s.id, name: 'Evil', data: html }); assert.equal(r1.statusCode, 400); assert.match(r1.json().error || r1.body, /not a font/);
  assert.equal((await a.act('sites', { action: 'upload-font', site_id: s.id, name: 'a;b{}', data: woff2() })).statusCode, 400);
  assert.equal((await a.act('sites', { action: 'upload-font', site_id: s.id, name: 'Serif', data: woff2() })).statusCode, 400, 'not a built-in name');
  assert.equal((await a.act('sites', { action: 'upload-font', site_id: s.id, name: 'Huge', data: Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(401 * 1024)]).toString('base64') })).statusCode, 400);
  assert.equal((await a.act('sites', { action: 'upload-font', site_id: s.id, name: 'brand sans', data: woff2() })).statusCode, 409);
  assert.equal((await b.act('sites', { action: 'upload-font', site_id: s.id, name: 'Foreign', data: woff2() })).statusCode, 404);
  assert.equal((await a2.act('sites', { action: 'upload-font', site_id: s.id, name: 'Sibling project', data: woff2() })).statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM site_fonts')).n), 1);
  // served: safe type, no sniffing, cross-origin readable (the page may be on another origin), and only from the site that owns it
  const f = await pub(`/site/${s.slug}/_font/${up.id}.woff2`);
  assert.equal(f.statusCode, 200); assert.equal(f.headers['content-type'], 'font/woff2'); assert.equal(f.headers['x-content-type-options'], 'nosniff'); assert.equal(f.headers['access-control-allow-origin'], '*');
  assert.match(f.headers['content-security-policy'], /sandbox/); assert.equal(f.rawPayload.subarray(0, 4).toString(), 'wOF2');
  assert.equal((await pub(`/site/${s2.slug}/_font/${up.id}.woff2`)).statusCode, 404, 'a sibling site cannot serve it');
  assert.equal((await pub(`/site/${s.slug}/_font/${up.id}.ttf`)).statusCode, 404, 'the extension must match the stored type');
  assert.equal((await pub(`/site/${s.slug}/_font/999999.woff2`)).statusCode, 404);
  // used on a page
  await setContent(a, s.pages[0].id, [{ type: 'heading', text: 'Hi', level: 1, font: 'Brand Sans' }, { type: 'heading', text: 'No such font', level: 2, font: 'Unknown Font' }]);
  await publish(a, s);
  const page = await pub(`/site/${s.slug}/`);
  assert.match(page.body, new RegExp(`@font-face\\{font-family:'Brand Sans';src:url\\('[^']*/site/${s.slug}/_font/${up.id}\\.woff2'\\) format\\('woff2'\\)`));
  assert.match(page.body, /font-family:&#39;Brand Sans&#39;,sans-serif/); assert.ok(!/Unknown Font/.test(page.body.replace(/No such font/, '')), 'a font that was not uploaded draws nothing');
  // a site-settings save cannot add or drop fonts
  await a.must('sites', { action: 'save-settings', site_id: s.id, theme_primary: '#112233', theme_bg: '#ffffff', theme_text: '#111111', theme_font: 'system', theme_radius: 'soft', lang: 'en' });
  assert.equal(JSON.parse((await one('SELECT settings FROM site_sites WHERE id=?', [s.id])).settings).fonts.length, 1);
  // removing
  assert.equal((await b.act('sites', { action: 'delete-font', site_id: s.id, font_id: up.id })).statusCode, 404);
  assert.equal((await a2.act('sites', { action: 'delete-font', site_id: s.id, font_id: up.id })).statusCode, 404);
  await a.must('sites', { action: 'delete-font', site_id: s.id, font_id: up.id });
  assert.equal((await pub(`/site/${s.slug}/_font/${up.id}.woff2`)).statusCode, 404);
});

test('D-A4-024 pageview trigger: raised only for a contact named by a link signed for THIS project, and never into another workspace', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const ca = await createContactTx(a.scope, { name: 'Pat A', email: 'pat-a@example.com' });
  const cb = await createContactTx(b.scope, { name: 'Pat B', email: 'pat-b@example.com' });
  for (const t of [a, b]) await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published','{}','funnel_website_pageview')", [t.workspaceId, t.projectId, 'On view']);
  const sa = await mkSite(a); const sb = await mkSite(b);
  await publish(a, sa); await publish(b, sb);
  const events = (wid) => q("SELECT contact_id, payload FROM crm_workflow_events WHERE workspace_id=? AND event_type='funnel_website_pageview'", [wid]);
  const settle = () => new Promise((r) => setTimeout(r, 400));
  // no link, a forged link, and a link signed for the other workspace all raise nothing
  await pub(`/site/${sa.slug}/`); await pub(`/site/${sa.slug}/?rhc=${ca.id}.${'0'.repeat(20)}`); await pub(`/site/${sa.slug}/?rhc=${W.pageviewKey(b.workspaceId, b.projectId, cb.id)}`); await pub(`/site/${sa.slug}/?rhc=${W.pageviewKey(b.workspaceId, b.projectId, ca.id)}`);
  await settle();
  assert.equal((await events(a.workspaceId)).length, 0); assert.equal((await events(b.workspaceId)).length, 0);
  // a link made in the app for a contact of this project
  const link = await a.must('site-builder', { action: 'pageview-link', page_id: sa.pages[0].id, contact_id: ca.id });
  assert.match(link.url, /\/site\/[^/]+\/[^?]*\?rhc=\d+\.[a-f0-9]{20}$/);
  const key = new URL(link.url).searchParams.get('rhc');
  const r = await pub(`/site/${sa.slug}/?rhc=${key}&utm_source=fb&utm_campaign=roof`); assert.equal(r.statusCode, 200);
  await settle();
  const ev = await events(a.workspaceId);
  assert.equal(ev.length, 1); assert.equal(Number(ev[0].contact_id), Number(ca.id));
  const pay = JSON.parse(ev[0].payload); assert.equal(pay.utm_source, 'fb'); assert.equal(pay.utm_campaign, 'roof'); assert.match(pay.url, /^http/);
  assert.equal((await events(b.workspaceId)).length, 0, 'nothing reaches the other workspace');
  // the same key on another workspace's site does nothing: the signature covers the workspace and project
  await pub(`/site/${sb.slug}/?rhc=${key}`); await settle();
  assert.equal((await events(b.workspaceId)).length, 0);
  assert.equal((await events(a.workspaceId)).length, 1);
  // a link cannot be made for a contact of another workspace, and not from another workspace's page
  assert.equal((await a.act('site-builder', { action: 'pageview-link', page_id: sa.pages[0].id, contact_id: cb.id })).statusCode, 404);
  assert.equal((await b.act('site-builder', { action: 'pageview-link', page_id: sa.pages[0].id, contact_id: cb.id })).statusCode, 404);
  // no workflow listening: nothing is logged
  await q("UPDATE crm_workflows SET status='draft' WHERE workspace_id=?", [a.workspaceId]);
  const before_ = (await events(a.workspaceId)).length;
  await pub(`/site/${sa.slug}/?rhc=${key}`); await settle();
  assert.equal((await events(a.workspaceId)).length, before_);
});

test('public page: address values are escaped, the cookie banner and schema are drawn, and the new elements reach the visitor', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await mkSite(a);
  await a.must('sites', { action: 'save-settings', site_id: s.id, theme_primary: '#112233', theme_bg: '#ffffff', theme_text: '#111111', theme_font: 'system', theme_radius: 'soft', lang: 'en',
    biz_auto: '1', biz_type: 'RoofingContractor', biz_name: 'Roof Co', biz_phone: '+1 859 555 0100', biz_city: 'Richmond', biz_region: 'KY',
    ck_enabled: '1', ck_region: 'eu', ck_title: 'Cookies', ck_accept: 'Accept all', ck_reject: 'Reject all', ck_choices: 'Choices', ck_analytics: '1', ck_marketing: '1', ck_name_0: '_ga', ck_purpose_0: 'Counts visits', ck_cat_0: 'analytics', ck_exp_0: '2 years' });
  await setContent(a, s.pages[0].id, [
    { type: 'heading', text: 'Welcome {{url.name|neighbor}}', level: 1 },
    { type: 'richtext', text: '> A quote\n\n- one\n  - two' },
    { type: 'counter', value: 250, label: 'Roofs' }, { type: 'progress', label: 'Done', percent: 70 },
    { type: 'video', url: '<iframe src="https://fast.wistia.net/embed/iframe/abcdefghij" onload="alert(1)"></iframe>' },
    { type: 'button', label: 'Text us', href: 'sms:+18595550100?body=Quote%20please' },
  ], { seo: { schema: '{"@type":"FAQPage","mainEntity":[]}' } });
  await publish(a, s);
  const evil = await pub(`/site/${s.slug}/?name=${encodeURIComponent('<script>alert(1)</script>')}`, { 'cf-ipcountry': 'DE' });
  assert.equal(evil.statusCode, 200);
  assert.ok(!evil.body.includes('<script>alert(1)'), 'the value is escaped'); assert.match(evil.body, /Welcome &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match((await pub(`/site/${s.slug}/`)).body, /Welcome neighbor/);
  assert.match(evil.body, /<blockquote>/); assert.match(evil.body, /<b data-to="250"/); assert.match(evil.body, /fast\.wistia\.net\/embed\/iframe\/abcdefghij/); assert.ok(!/onload=/.test(evil.body));
  assert.match(evil.body, /href="sms:\+18595550100\?body=Quote%20please"/);
  assert.match(evil.body, /<script type="application\/ld\+json"[^>]*>\{"@context":"https:\/\/schema\.org","@type":"RoofingContractor"/); assert.match(evil.body, /"@type":"FAQPage"/);
  assert.match(evil.body, /id="rh-ck"/, 'a visitor in Europe is asked');
  assert.ok(!/id="rh-ck"/.test((await pub(`/site/${s.slug}/`, { 'cf-ipcountry': 'US' })).body), 'a visitor in the US is not');
  assert.match(evil.headers['content-security-policy'], /script-src 'nonce-/, 'the page policy is still in force');
  assert.match(evil.headers['content-security-policy'], /sandbox/);
});

test('page content: a member can save the new elements, and bad ones are refused with a plain message', async () => {
  const a = await tenant('owner-a@example.com'); const member = await a.addUser('member');
  const s = await mkSite(a);
  await member.must('site-builder', { action: 'save-page', page_id: s.pages[0].id, content: body([{ type: 'testimonial', items: [{ quote: 'Great', name: 'Jo' }] }, { type: 'slider', images: [{ src: 'https://example.com/a.jpg', alt: 'a' }] }, { type: 'social', items: [{ network: 'facebook', url: 'https://facebook.com/x' }] }]) });
  for (const bad of [{ type: 'video', url: '<iframe src="https://evil.example/x"></iframe>' }, { type: 'button', label: 'x', action: 'download', href: 'https://example.com/a', download_name: '../a' }, { type: 'heading', text: 'x', font: 'a;b' }, { type: 'heading', text: 'x', gradient_from: '#112233' }]) {
    const r = await member.act('site-builder', { action: 'save-page', page_id: s.pages[0].id, content: body([bad]) });
    assert.equal(r.statusCode, 400, JSON.stringify(bad));
  }
  const api = await createBrowser(app).get('/api/v1/ghl/funnels/page/versions?pageId=1', UA);
  assert.ok([401, 403].includes(api.statusCode), 'the versions list needs a key');
});
