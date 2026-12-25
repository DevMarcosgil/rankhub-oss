// test/mobile.layout.test.js — the phone layout (r9 mobile, approved 2026-10-05). Three layers:
//   1. the nav model (src/ui/mobile-nav.js): tabs per app, grouped More sheet, detail/internal pages never in nav;
//   2. server render: tabs + More sheet + phone header in the HTML, every nav href resolves, desktop pieces still there;
//   3. a real phone-width render in headless Chrome (skipped when Chrome is not installed): no long nav list above
//      the main content, bottom tabs visible with the right links, one-row header, no page-level horizontal scroll,
//      and the same pages at desktop width still show the rail and the desktop head with no phone pieces.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { load } from 'cheerio';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const field = await import('../src/field/store.js');
const { TOOLKITS, toolPath } = await import('../src/ia.js');
const { mobileNav, NAV_EXCLUDED, FIELD_GROUPS } = await import('../src/ui/mobile-nav.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

const root = path.resolve(import.meta.dirname, '..');
const TAB_HREFS = {
  field: ['/field/board', '/field/camera', '/field/board?view=list', '/field/timesheets'],
  crm: ['/crm/contacts', '/crm/opportunities', '/crm/conversations', '/crm/tasks'],
  seo: ['/seo/dashboard', '/seo/position-tracking', '/seo/site-audit', '/local/map-rank'],
  pm: ['/pm/properties', '/pm/maintenance', '/pm/turns', '/pm/leases'],
};
const PAGES = { field: '/field/board', crm: '/crm/contacts', seo: '/seo/dashboard', pm: '/pm/properties' };
// A rendered tab href minus the ?project= the partial appends (EJS writes & as &amp;): '/field/board?view=list'.
const tabPath = (h) => { const [p, qs = ''] = h.replace(/&amp;/g, '&').split('?'); const sp = new URLSearchParams(qs); sp.delete('project'); const rest = sp.toString(); return rest ? `${p}?${rest}` : p; };
const allHrefs = (m) => [...m.tabs.map((t) => t.href), ...m.groups.flatMap((g) => g.links.map((l) => l.href))];

// ---------- 1. nav model (no database) ----------
test('tabs per app: four destinations plus More, SEO Home follows the mode', () => {
  for (const app of ['field', 'crm', 'seo']) assert.deepEqual(mobileNav({ app }).tabs.map((t) => t.href), TAB_HREFS[app], app);
  assert.deepEqual(mobileNav({ app: 'field' }).tabs.map((t) => t.label), ['Board', 'Camera', 'Jobs', 'Time']);
  assert.deepEqual(mobileNav({ app: 'crm' }).tabs.map((t) => t.label), ['Contacts', 'Deals', 'Inbox', 'Tasks']);
  assert.deepEqual(mobileNav({ app: 'seo' }).tabs.map((t) => t.label), ['Home', 'Ranks', 'Audit', 'Local']);
  assert.equal(mobileNav({ app: 'seo', uiMode: 'simple' }).tabs[0].href, '/seo', 'Simple home in Simple mode');
  assert.equal(mobileNav({ app: 'nonsense' }).app, 'seo', 'unknown app falls back to seo');
  assert.ok(mobileNav({ app: 'field', currentPath: '/field/job' }).tabs[0].current, 'a job page lights the Board tab');
  // 2026-10-06: Jobs is the job list (the board's list view), not Customers; Customers stays in More.
  const list = mobileNav({ app: 'field', currentPath: '/field/board', currentUrl: '/field/board?project=2&view=list' }).tabs;
  assert.deepEqual(list.map((t) => [t.label, t.current]), [['Board', false], ['Camera', false], ['Jobs', true], ['Time', false]]);
  assert.deepEqual(mobileNav({ app: 'field', currentPath: '/field/board', currentUrl: '/field/board?project=2' }).tabs.map((t) => t.current), [true, false, false, false]);
  assert.ok(mobileNav({ app: 'field' }).groups.find((g) => g.title === 'Jobs').links.some((l) => l.href === '/field/customers'), 'Customers is in More');
  assert.ok(!mobileNav({ app: 'seo', currentPath: '/seo/backlinks' }).tabs[0].current, '/seo/* is not Home');
});

test('More sheet groups: Field by its ia.js sections (BQ-14), CRM by toolkit section, SEO by toolkit', () => {
  const f = mobileNav({ app: 'field' });
  assert.deepEqual(f.groups.map((g) => g.title), ['Jobs', 'Photos', 'Sales', 'Money', 'Resources', 'Integrations', 'Settings']); // Property management moved to its own app (2026-10-12)
  const has = (g, slugs) => slugs.forEach((s) => assert.ok(f.groups.find((x) => x.title === g).links.some((l) => l.href === `/field/${s}`), `${g} has ${s}`));
  has('Jobs', ['board', 'customers', 'calendar', 'dispatch', 'checklists', 'map', 'trash', 'search', 'measure']);
  has('Photos', ['camera', 'feed', 'photos', 'reports', 'share', 'photo-ai']);
  has('Sales', ['proposals', 'templates']);
  has('Money', ['profit', 'expenses', 'timesheets', 'report-builder', 'commissions']);
  has('Resources', ['documents', 'catalog', 'snippets']);
  has('Integrations', ['import', 'export', 'webhooks']);
  has('Settings', ['team', 'settings', 'workflows', 'organize']);
  const crm = mobileNav({ app: 'crm' });
  const crmSections = TOOLKITS.find((t) => t.key === 'crm').sections.map((s) => s.title);
  assert.deepEqual(crm.groups.map((g) => g.title), crmSections);
  const seo = mobileNav({ app: 'seo', currentToolkit: TOOLKITS.find((t) => t.key === 'local') });
  assert.equal(seo.groups[0].title, 'Workspace');
  assert.ok(seo.groups.find((g) => g.title === 'Local').open, 'the current toolkit opens');
  for (const tk of TOOLKITS.filter((t) => t.app === 'seo' && t.key !== 'assets')) assert.ok(seo.groups.some((g) => g.title === tk.title), tk.title);
  assert.ok(!seo.groups.some((g) => g.title === 'Assets'), 'assets hidden off the internal plan');
  // Day 1 follow-up (Dec 20, 2026): the phone Workspace "Setup" entry must open the
  // setup wizard (/setup), not the legacy /onboarding page.
  assert.equal(seo.groups[0].links.find((l) => l.title === 'Setup')?.href, '/setup', 'phone Setup opens the wizard');
  assert.ok(!allHrefs(seo).includes('/apps/playbook'), 'internal-only tools hidden off the internal plan');
  assert.ok(allHrefs(mobileNav({ app: 'seo', internal: true })).includes('/apps/playbook'));
});

test('detail and internal pages are never a tab or a More link (fixture: the exclusion list is not empty)', () => {
  for (const p of ['/field/job', '/field/photo', '/field/proposal', '/field/order', '/field/status', '/field/whats-new', '/field/mobile']) assert.ok(NAV_EXCLUDED.has(p), p);
  for (const app of ['field', 'crm', 'seo']) for (const internal of [false, true]) {
    const hrefs = allHrefs(mobileNav({ app, internal }));
    const bad = hrefs.filter((h) => NAV_EXCLUDED.has(h));
    assert.deepEqual(bad, [], `${app}: ${bad}`);
  }
});

test('every Field tool that is not a detail page sits in exactly one More group', () => {
  const field = TOOLKITS.find((t) => t.key === 'field').sections.flatMap((s) => s.tools).map((t) => toolPath('field', t.slug)).filter((h) => !NAV_EXCLUDED.has(h));
  const grouped = FIELD_GROUPS.flatMap((g) => g.slugs.map((s) => `/field/${s}`));
  assert.deepEqual(field.filter((h) => !grouped.includes(h)), [], 'missing from the Field More sheet');
  assert.deepEqual(grouped.filter((h, i) => grouped.indexOf(h) !== i), [], 'listed twice');
  assert.deepEqual(grouped.filter((h) => !field.includes(h)), [], 'not a Field page (or excluded)');
});

test('phone CSS: everything sits under max-width 768px; the desktop rail and head are hidden only there', () => {
  const css = fs.readFileSync(path.join(root, 'public/app.css'), 'utf8');
  const at = css.indexOf('/* ---- Phone layout (r9 mobile');
  assert.ok(at > 0, 'phone block present');
  const block = css.slice(at);
  const phone = block.slice(block.indexOf('@media (max-width: 768px) {'));
  for (const sel of ['.topbar > form.search, .topbar > .topbar-mid { display: none; }', '.rail, body.rail-collapsed .rail { display: none; }', '.page-head { display: none; }', '.account > .mode-switch', 'body.kbd-open .m-tabs', 'env(safe-area-inset-bottom)', 'font-size: 16px', 'min-height: 44px']) assert.ok(phone.includes(sel), `phone rule: ${sel}`);
  // Outside the media query the only new rule hides the phone pieces, so desktop is unchanged.
  const top = block.slice(0, block.indexOf('@media (max-width: 768px) {'));
  assert.match(top, /\.m-acct, \.palette-close, \.m-tabs, \.m-head[^{]*\{ display: none; \}/);
  assert.ok(!fs.existsSync(path.join(root, 'views/partials/field-bottom-nav.ejs')), 'the old field-only nav is retired');
  assert.ok(!/field-bottom-nav/.test(fs.readFileSync(path.join(root, 'public/skin-field.css'), 'utf8')));
});

// ---------- 2. server render ----------
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['pm'], { source: 'owner' }); // the PM phone nav is checked too (2026-10-12)
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Other', `other-${email.split('@')[0]}.example`]);
  await q("UPDATE users SET ui_mode='advanced' WHERE id=?", [userId]);
  const session = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const b = createBrowser(app, { cookie: `rh_session=${session}; rh_project=${p.insertId}` });
  return { b, session, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId } };
}
const tabsHtml = (html) => { const a = html.indexOf('<nav class="m-tabs"'); return a < 0 ? '' : html.slice(a, html.indexOf('<details class="m-more"', a)); };
const sheetHtml = (html) => load(html)('.m-tabs .m-sheet').html() || '';
const hrefsIn = (s) => [...s.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));

test('each app renders its bottom tabs, a grouped More sheet without detail pages, and the phone header', async () => {
  const t = await tenant('m-render@test.local');
  await field.createJobTx(t.scope, { customer_name: 'Pat Moore', status: 'Scheduled', price: '1200' });
  for (const [appKey, url] of Object.entries(PAGES)) {
    const r = await t.b.get(url);
    assert.equal(r.statusCode, 200, url);
    const html = r.body;
    assert.match(html, new RegExp(`<nav class="m-tabs" data-app-tabs="${appKey}"`), url);
    assert.deepEqual(hrefsIn(tabsHtml(html)).map(tabPath), TAB_HREFS[appKey], `${url} tabs`);
    const sheet = sheetHtml(html);
    assert.ok(sheet.includes('class="m-group-title"'), `${url} grouped`);
    assert.match(sheet, /name="project" value="\d+"/, `${url} project switcher in More`);
    for (const ex of NAV_EXCLUDED) assert.ok(!hrefsIn(sheet + tabsHtml(html)).some((h) => h.split('?')[0] === ex), `${url}: ${ex} in phone nav`);
    assert.ok(!html.includes('field-bottom-nav'), 'old nav gone');
    // Header: one account button holds Simple/Advanced, settings and sign out; the desktop pieces stay in the DOM.
    assert.match(html, /<details class="topmenu m-acct">[\s\S]*?class="m-mode"[\s\S]*?value="simple"[\s\S]*?value="advanced"[\s\S]*?Settings[\s\S]*?action="\/logout"/);
    // 2026-11-14 (Marcos): portrait shows what the landscape sidebar does: project picker, Home, Actions, Notifications, Billing, Connect, help.
    const acct = html.slice(html.indexOf('<details class="topmenu m-acct">'), html.indexOf('</details>', html.indexOf('<details class="topmenu m-acct">')));
    assert.match(acct, /class="m-acct-proj"[\s\S]*?name="project" value="\d+"/, `${url}: project picker in the account menu`);
    for (const h of ['/overview', '/actions', '/crm/notifications', '/billing', '/settings/connections', '/crm/launchpad']) assert.ok(acct.includes(`href="${h}"`), `${url}: ${h} in the phone account menu`);
    assert.match(html, /<form class="mode-switch"/, 'desktop mode switch unchanged');
    assert.match(html, /<aside class="rail"/, 'desktop rail unchanged');
    assert.match(html, /data-palette-close/, 'search sheet close button');
  }
  // Field look (#334): the Job Board is a crm-head page ("Jobs", Board/List tabs, New job) and, like /crm/contacts, draws no m-head.
  // The Semrush-head checks moved to the Job Map, a shared-head Field page.
  const board = (await t.b.get(PAGES.field)).body;
  assert.match(board, /<header class="crm-head">[\s\S]*?<h1>Jobs<\/h1>/, 'crm-head row');
  assert.equal(board.split('<div class="m-head">').length - 1, 0, 'no m-head on a crm-head page');
  const map = (await t.b.get('/field/map')).body;
  assert.match(map, /<div class="m-head">[\s\S]*?<p class="m-title" role="heading" aria-level="1">Job Map<\/p>/, 'short title, no ": domain"');
  assert.match(map, /<h1>Job Map: <span class="h1-target">/, 'desktop H1 unchanged');
  assert.match(map, /class="topmenu m-dots"[\s\S]*?Export to PDF[\s\S]*?class="api-call[\s\S]*?How to use/, 'the page menu holds Export, API, How to use');
  assert.match(map, /class="topmenu m-proj"/, 'project chip');
});

test('every phone nav href resolves (no 404 or 500) in each app', async () => {
  const t = await tenant('m-links@test.local');
  const seen = new Set();
  for (const url of Object.values(PAGES)) {
    const html = (await t.b.get(url)).body;
    for (const h of hrefsIn(tabsHtml(html) + sheetHtml(html))) seen.add(h);
  }
  assert.ok(seen.size > 60, `collected ${seen.size} links`);
  const bad = [];
  for (const h of seen) {
    const r = await t.b.get(h);
    if (r.statusCode === 404 || r.statusCode >= 500) bad.push(`${h} ${r.statusCode}`);
  }
  assert.deepEqual(bad, []);
});

test('Job Board on a phone: status tabs with counts, New job button and Move only with jobs.edit, next date', async () => {
  const t = await tenant('m-board@test.local');
  const soon = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  await field.createJobTx(t.scope, { customer_name: 'Pat Moore', status: 'Scheduled', price: '1200', date_build_start: soon });
  await field.createJobTx(t.scope, { customer_name: 'Lee Carter', status: 'Needs Bid' });
  const html = (await t.b.get(`/field/board?project=${t.projectId}`)).body;
  assert.match(html, /<nav class="m-status-tabs" data-board-tabs/);
  assert.match(html, /data-col="\d+" aria-pressed="false">Scheduled <span class="count-pill">1<\/span>/);
  assert.match(html, /class="m-fab" href="\/field\/board\?project=\d+&amp;new=1#new-job"/);
  assert.match(html, new RegExp(`Next: Build start ${soon}`));
  assert.match(html, /<select name="status" aria-label="Status">/, 'the status dropdown stays on the card (and is the one status control)');
  assert.match(html, /<button class="btn-ghost" type="submit">Update status<\/button>/);
  assert.match(html, /<div class="panel board-filters" id="board-filters">/);
});

// ---------- 3. real phone-width render (headless Chrome) ----------
const hasChrome = fs.existsSync(DEFAULT_CHROME);
test('phone render at 390x844: no nav list above main, tabs visible, one-row header, no sideways scroll; desktop untouched', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const t = await tenant('m-chrome@test.local');
  await field.createJobTx(t.scope, { customer_name: 'Pat Moore', status: 'Scheduled', price: '1200' });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: t.session, rh_project: t.projectId });
    for (const [appKey, url] of Object.entries(PAGES)) {
      const m = await phone.open(base + url);
      assert.deepEqual(m.navAbove, [], `${url}: nav list above main`);
      assert.ok(m.mainTop <= 60, `${url}: main starts at ${m.mainTop}px (one slim header row)`);
      assert.ok(m.topbarHeight <= 60, `${url}: top bar ${m.topbarHeight}px`);
      assert.equal(m.overflow, false, `${url}: page scrolls sideways (${m.sw}px) ${JSON.stringify(m.offenders)}`);
      assert.ok(m.tabsVisible && m.tabsBottom === 844, `${url}: bottom tabs fixed to the bottom`);
      assert.deepEqual(m.tabHrefs.map(tabPath), TAB_HREFS[appKey]);
      assert.equal(m.pageHeadVisible, false, `${url}: desktop head hidden`);
      assert.equal(m.mHeadVisible, !['/crm/contacts', '/field/board'].includes(url), `${url}: phone head on Semrush-style pages (crm-head pages, the Job Board since the Field look, draw none)`);
    }
    const sheet = await phone.evaluate("(() => { const d = document.querySelector('[data-m-more]'); d.open = true; const s = d.querySelector('.m-sheet').getBoundingClientRect(); return { h: s.height, bottom: s.bottom, links: d.querySelectorAll('.m-group a').length }; })()");
    assert.ok(sheet.links > 5 && sheet.h > 100 && sheet.bottom <= 844, `More sheet opens above the tabs ${JSON.stringify(sheet)}`);
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const url of Object.values(PAGES)) {
      const d = await phone.open(base + url);
      assert.equal(d.tabsVisible, false, `${url}: no bottom tabs on desktop`);
      assert.equal(d.mHeadVisible, false, `${url}: no phone head on desktop`);
      assert.equal(await phone.evaluate("document.querySelector('.rail #classic-sidebar').checkVisibility()"), true, `${url}: rail on desktop`);
      assert.equal(await phone.evaluate("getComputedStyle(document.querySelector('.m-acct')).display"), 'none', `${url}: account button is phone-only`);
    }
  } finally { await phone.close(); }
});

test('phone top bar shows the app menu without overlap and desktop shows Home alongside subscribed apps', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const t = await tenant('m-topbar@test.local');
  if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  const BOXES = `(() => { const q = (s) => { const e = document.querySelector(s); if (!e || !e.checkVisibility()) return null; const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; };
    return { mark: q('.topbar .brand .mark'), app: q('.topbar .app-menu-btn'), search: q('.topbar [data-palette-open]'), bell: q('.topbar .notif > summary'), avatar: q('.topbar .m-avatar'),
      word: [...document.querySelectorAll('.topbar .brand > span:not(.mark)')].some((e) => e.checkVisibility()), menus: document.querySelectorAll('.topbar .app-menu').length,
      pills: !![...document.querySelectorAll('.topbar .app-pills .app-link')].find((e) => e.checkVisibility()),
      names: [...document.querySelectorAll('.topbar .app-menu .app-menu-item')].map((e) => e.textContent.replace(/soon/, '').trim()) }; })()`;
  const disjoint = (a, b) => a.r <= b.l + 0.5 || b.r <= a.l + 0.5 || a.b <= b.t + 0.5 || b.b <= a.t + 0.5;
  const shot = process.env.MOBILE_SHOT_DIR;
  try {
    await phone.setCookies(base, { rh_session: t.session, rh_project: t.projectId });
    const m = await phone.open(base + '/overview');
    assert.equal(m.overflow, false, `/overview scrolls sideways (${m.sw}px) ${JSON.stringify(m.offenders)}`);
    const b = await phone.evaluate(BOXES);
    assert.equal(b.word, false, 'brand wordmark hidden at phone width');
    assert.equal(b.menus, 1, 'one app control');
    assert.equal(b.pills, false, 'no pill row at phone width');
    for (const n of ['SEO', 'CRM', 'Field', 'Concierge', 'Books', 'Property Management']) assert.ok(b.names.includes(n), `app menu lists ${n}: ${JSON.stringify(b.names)}`);
    const parts = ['mark', 'app', 'search', 'bell', 'avatar'];
    for (const k of parts) assert.ok(b[k], `${k} visible`);
    for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) assert.ok(disjoint(b[parts[i]], b[parts[j]]), `${parts[i]} overlaps ${parts[j]}: ${JSON.stringify([b[parts[i]], b[parts[j]]])}`);
    for (const k of parts) assert.ok(b[k].r <= 390 && b[k].l >= 0, `${k} inside the screen`);
    if (shot) { fs.mkdirSync(shot, { recursive: true }); fs.writeFileSync(path.join(shot, process.env.MOBILE_SHOT_NAME || 'after-overview.png'), await phone.screenshot()); }
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await phone.open(base + '/overview');
    const d = await phone.evaluate(BOXES);
    assert.equal(d.menus, 1);
    assert.equal(d.app, null, 'app menu hidden on desktop');
    assert.deepEqual(await phone.evaluate("[...document.querySelectorAll('.topbar .app-pills .app-link')].filter(e=>e.checkVisibility()).map(e=>e.textContent.trim())"),
      ['Home','SEO','CRM','Field','Concierge','Books','Property Management']);
    assert.equal(await phone.evaluate("document.querySelector('.app-pills .active').getAttribute('href')"), '/overview');
    assert.equal(d.word, true, 'Classic shows the full wordmark at desktop width');
  } finally { await phone.close(); }
});

test('Jobs tab (2026-10-06): the job list shows each job (Job ID, customer, status) as one link to its Job page', async () => {
  const t = await tenant('m-joblist@test.local');
  const job = await field.createJobTx(t.scope, { customer_name: 'Lee Listing', status: 'Scheduled', price: '1200' });
  const r = await t.b.get(`/field/board?project=${t.projectId}&view=list`);
  assert.equal(r.statusCode, 200);
  const html = r.body;
  assert.doesNotMatch(html, /Could not load/);
  assert.match(html, new RegExp(`<a class="field-joblist-row" href="/field/job\\?project=${t.projectId}&job=${job.id}"><strong class="mono">[^<]+</strong> <span class="field-joblist-name">Lee Listing</span> <span class="chip">Scheduled</span></a>`));
  assert.doesNotMatch(html, /<div class="field-board"/, 'no status columns in the list view');
  assert.match(html, /<input type="hidden" name="view" value="list">/, 'filters keep the list view');
  assert.match(tabsHtml(html), /class="m-tab active" aria-current="page"><svg[^]*?<span>Jobs<\/span>/, 'Jobs tab is the current tab');
  const board = (await t.b.get(`/field/board?project=${t.projectId}`)).body;
  assert.match(board, /<div class="field-board"/);
  assert.match(board, new RegExp(`href="/field/board\\?project=${t.projectId}&amp;view=list"\\s*>List view</a>`));
});

test('program P1: the phone nav never links an app the workspace lacks or an app with no pages yet', () => {
  const free = mobileNav({ app: 'crm', apps: new Set(['seo']) });
  assert.deepEqual(free.tabs, [], 'no CRM tabs without the CRM app');
  assert.deepEqual(free.groups, []);
  const all = mobileNav({ app: 'books', apps: new Set(['seo', 'crm', 'field', 'concierge', 'books']) });
  assert.deepEqual(all.tabs.map((t) => t.href), ['/books/home', '/books/accounts', '/books/journal', '/books/trial-balance'], 'Books tabs: Home, Accounts, Journal, Reports (Books P2)');
  assert.ok(all.groups.length > 0 && all.groups.every((g) => g.links.every((l) => l.href.startsWith('/books/'))), 'Books More links are Books pages only');
  const noBooks = mobileNav({ app: 'books', apps: new Set(['seo']) });
  assert.deepEqual(noBooks.tabs, [], 'no Books tab without the Books app');
  const legacy = mobileNav({ app: 'field' });
  assert.ok(legacy.tabs.length === 4, 'no apps argument: unchanged behaviour for every existing caller');
});
