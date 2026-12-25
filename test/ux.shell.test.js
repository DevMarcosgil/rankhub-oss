// Classic shell coverage for navigation, business switching, search and notifications.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { load } from 'cheerio';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q } = await import('../src/db.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup(email, ws, apps = ['crm']) {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'U', workspace: ws } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: `${ws.toLowerCase().replace(/\W/g, '')}.com`, name: ws, location_code: '1017818' } });
  const user = (await q('SELECT id, workspace_id FROM users WHERE email = ?', [email]))[0];
  await setWorkspaceApps(user.workspace_id, apps, { source: 'owner' });
  const project = (await q('SELECT id FROM projects WHERE workspace_id = ?', [user.workspace_id]))[0];
  return { cookie, wid: user.workspace_id, uid: user.id, pid: project.id };
}

const paletteOf = (body) => JSON.parse(body.match(/<script type="application\/json" id="rh-palette">([\s\S]*?)<\/script>/)[1]);

test('shell: workflow groups, active tool, project switcher, search and account stay available across apps', async () => {
  const a = await signup('shell@example.com', 'Shell Co');
  for (const [url, title] of [['/seo/domain-overview', 'Domain Overview'], ['/crm/dashboard', 'Dashboard']]) {
    const res = await app.inject({ url, headers: { cookie: a.cookie } });
    assert.equal(res.statusCode, 200);
    const $ = load(res.body);
    assert.equal($('html').attr('data-shell'), 'classic');
    assert.equal($('main#classic-content').length, 1);
    assert.equal($('#classic-sidebar .classic-workflows summary').length, 4, 'only enabled workflows are offered');
    assert.match($('#classic-sidebar .classic-tool-nav [aria-current="page"]').text(), new RegExp(title));
    assert.equal($('button[data-rail-collapse]').length, 2);
    assert.equal($('#classic-sidebar .acct-name').text(), 'Shell Co');
    const projectForm = $('#classic-sidebar .acct-switch form[action="/projects/select"]');
    assert.equal(projectForm.find('input[name="_csrf"]').length, 1);
    assert.equal(projectForm.find('button[name="project"]').val(), String(a.pid));
    assert.equal($('form[aria-label="Choose your view"]').length, 0, 'ROS is gated');
    if (url.startsWith('/seo/')) assert.equal($('nav.crumbs [aria-current="page"]').length, 1);
    for (const selector of ['.account > [data-palette-open]', '[data-notifications]', '.help', '.app-switcher']) {
      assert.equal($('header.topbar').find(selector).length, 1);
    }
    assert.ok($('link[href*="/static/classic-unified.css"]').length);
  }
  const res = await app.inject({ url: '/overview', headers: { cookie: a.cookie } });
  const palette = paletteOf(res.body);
  assert.ok(palette.some(x => x.h === '/seo/domain-overview'));
  assert.ok(palette.some(x => x.h === '/crm/contacts'));
  assert.ok(palette.some(x => x.project === a.pid && /shellco\.com/.test(x.s)));
  assert.ok(!palette.some(x => x.h === '/apps/playbook' || x.h?.startsWith('/field/')));
});

test('project switch replaces stale scope while preserving filters, and rejects a different workspace', async () => {
  const a = await signup('switch@example.com', 'Switch Co');
  const other = await signup('other-switch@example.com', 'Other Co');
  const next = await q('INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?, ?, ?, ?)', [a.wid, 'Second project', 'second.example', 'cps']);
  const back = `/overview?project=${a.pid}&tab=recent&d=switchco.com#overview-actions`;
  const change = await browserRequest(app, { method: 'POST', url: '/projects/select', headers: { cookie: a.cookie }, payload: { project: next.insertId, back } });
  assert.equal(change.statusCode, 302);
  assert.equal(change.headers.location, `/overview?project=${next.insertId}&tab=recent#overview-actions`);
  const loaded = await app.inject({ url: change.headers.location.split('#')[0], headers: { cookie: a.cookie } });
  const $ = load(loaded.body);
  assert.equal($('#classic-sidebar .acct-name').text(), 'Second project');
  assert.equal($('body').attr('data-brand'), 'cps');
  const denied = await browserRequest(app, { method: 'POST', url: '/projects/select', headers: { cookie: a.cookie }, payload: { project: other.pid, back } });
  assert.equal(denied.statusCode, 404);
  assert.doesNotMatch([].concat(denied.headers['set-cookie'] || []).join(';'), /rh_project=/);
});

test('shell: the palette JSON cannot break out of its script tag', async () => {
  const a = await signup('xss@example.com', 'Esc Co');
  await q('UPDATE projects SET name = ? WHERE id = ?', ['</script><script>alert(1)</script>', a.pid]);
  const res = await app.inject({ method: 'GET', url: '/overview', headers: { cookie: a.cookie } });
  assert.equal(res.statusCode, 200);
  assert.ok(!res.body.includes('</script><script>alert(1)'), 'raw project name never lands in the page');
  const pal = paletteOf(res.body);
  assert.ok(pal.some((x) => x.t === '</script><script>alert(1)</script>'));
});

test('shell: non-tool pages highlight their workflow and expose app tools', async () => {
  const a = await signup('ov@example.com', 'Ov Co');
  const res = await app.inject({ method: 'GET', url: '/actions', headers: { cookie: a.cookie } });
  assert.equal(res.statusCode, 200);
  const $ = load(res.body);
  assert.equal($('#classic-sidebar .classic-workflows [aria-current="page"]').attr('href'), '/actions');
  assert.ok($('#classic-sidebar [aria-label="App tools"]').length);
});

test('palette contacts: signed-in only, this workspace only, wildcards are literal', async () => {
  const a = await signup('pa@example.com', 'Alpha Co');
  const z = await signup('pz@example.com', 'Zulu Co');
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)', [
    a.wid, a.pid, 'Dana Roofer', 'dana@example.com',
    a.wid, a.pid, 'Archived Dan', 'old@example.com',
    z.wid, z.pid, 'Dan Elsewhere', 'dan@zulu.com',
  ]);
  await q('UPDATE crm_contacts SET archived_at = NOW() WHERE name = ?', ['Archived Dan']);
  const anon = await app.inject({ method: 'GET', url: '/x/palette/contacts?q=dan' });
  assert.ok([302, 401].includes(anon.statusCode), 'anonymous is sent to sign in');
  assert.ok(!anon.body.includes('Dana'));
  const r = await app.inject({ method: 'GET', url: '/x/palette/contacts?q=dan', headers: { cookie: a.cookie } });
  assert.equal(r.statusCode, 200);
  const items = r.json().items;
  assert.deepEqual(items.map((x) => x.t), ['Dana Roofer']);
  assert.match(items[0].h, new RegExp(`^/crm/contacts\\?project=${a.pid}&contact=\\d+$`));
  const wild = await app.inject({ method: 'GET', url: '/x/palette/contacts?q=%25%25', headers: { cookie: a.cookie } });
  assert.deepEqual(wild.json().items, [], 'a % search is not a match-all');
  const short = await app.inject({ method: 'GET', url: '/x/palette/contacts?q=d', headers: { cookie: a.cookie } });
  assert.deepEqual(short.json().items, []);
});

test('notifications: open actions and overdue tasks of this workspace only', async () => {
  const a = await signup('na@example.com', 'Notif Co');
  const z = await signup('nz@example.com', 'Other Co');
  await q('INSERT INTO customer_actions (workspace_id, project_id, title, priority, created_by) VALUES (?, ?, ?, "high", ?), (?, ?, ?, "high", ?)', [a.wid, a.pid, 'Fix the title tags', a.uid, z.wid, z.pid, 'Secret other action', z.uid]);
  const [c] = await Promise.all([q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?, ?, ?)', [a.wid, a.pid, 'Pat'])]);
  await q('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at) VALUES (?, ?, ?, ?, NOW() - INTERVAL 1 DAY)', [a.wid, a.pid, c.insertId, 'Call Pat back']);
  const anon = await app.inject({ method: 'GET', url: '/x/notifications' });
  assert.ok([302, 401].includes(anon.statusCode) && !anon.body.includes('title tags'), 'anonymous is sent to sign in');
  const r = await app.inject({ method: 'GET', url: '/x/notifications', headers: { cookie: a.cookie } });
  const d = r.json();
  assert.equal(d.count, 2);
  assert.ok(d.items.some((n) => n.text === 'Call Pat back' && n.kind === 'Task overdue'));
  assert.ok(d.items.some((n) => /Fix the title tags/.test(n.text)));
  assert.ok(!JSON.stringify(d).includes('Secret other action'));
});

test('css: Inter with tabular numbers, blue links, green CTA kept, no monospace for numbers', async () => {
  const css = fs.readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
  assert.match(css, /--font: "Inter"/);
  assert.match(css, /--mono: var\(--font\)/);
  assert.match(css, /\.mono, \.num, td\.num, \.kpi \.value \{ font-family: var\(--font\); font-variant-numeric: tabular-nums; \}/);
  assert.match(css, /^a \{ color: var\(--link\);/m);
  assert.match(css, /--accent: #0f6b5c;/, 'our green stays the CTA colour');
  assert.match(css, /h1 \{ font-size: 20px; font-weight: 600; \}/);
});

test('palette filter ranks title prefix first and also matches the section path', () => {
  const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const listeners = [];
  const ctx = { window: {}, document: { addEventListener: (n, f) => listeners.push(n), querySelector: () => null, querySelectorAll: () => [] }, location: { pathname: '/' } };
  ctx.window.document = ctx.document;
  vm.runInNewContext(src, ctx);
  const f = ctx.window.RH.paletteFilter;
  const items = [{ t: 'Backlink Gap', s: 'SEO › Competitive analysis' }, { t: 'Keyword Gap', s: 'SEO › Competitive analysis' }, { t: 'Contacts', s: 'CRM › Contacts' }];
  assert.deepEqual(f(items, 'key').map((x) => x.t), ['Keyword Gap']);
  assert.deepEqual(f(items, 'gap').map((x) => x.t), ['Backlink Gap', 'Keyword Gap']);
  assert.deepEqual(f(items, 'crm').map((x) => x.t), ['Contacts']);
  assert.equal(f(items, '').length, 3);
});
