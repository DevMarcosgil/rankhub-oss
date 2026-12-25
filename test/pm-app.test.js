// test/pm-app.test.js — Property Management as its own app (Marcos, 2026-10-12): the sixth app key 'pm', migration 235,
// the /pm toolkit with the thirteen property pages moved out of Field, the 301s from every old /field/<page> URL, the pm
// gate on pages, REST and MCP, and the PM shell. Every name and address is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const ent = await import('../src/entitlements.js');
const { PLANS } = await import('../src/plans.js');
const { APPS, appHome, findToolkit, allTools, canonicalKey, toolkitsFor, PM_MOVED, JOB_ENGINE_TOOLKITS } = await import('../src/ia.js');
const { getTool } = await import('../src/tools/registry.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const PM_PAGES = ['properties', 'property', 'units', 'unit', 'maintenance', 'maintenance-request', 'approvals', 'inspections', 'inspection', 'turns', 'leases', 'lease', 'rent-roll'];
const { applyBillingEvent } = await import('../src/billing.js');
const { mobileNav, NAV_EXCLUDED } = await import('../src/ui/mobile-nav.js');
const { TOOLKIT_ICONS } = await import('../src/ui/icons.js');
const { createKey } = await import('../src/api/keys.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const root = new URL('..', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
// A signed-up workspace (signup seeds the legacy three, or all six for internal) plus the apps named here, one project.
async function tenant(email, { plan = 'pro', apps = ['pm'] } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan });
  if (apps.length) await ent.setWorkspaceApps(workspaceId, apps, { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Rentals', `rentals-${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
const bareWs = async (plan) => (await q('INSERT INTO workspaces (name, slug, plan) VALUES (?, UUID(), ?)', ['PM app test', plan])).insertId;
async function addProperty(workspaceId) {
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Rentals', `r${workspaceId}.example`])).insertId;
  await q('INSERT INTO pm_properties (workspace_id, project_id, name) VALUES (?,?,?)', [workspaceId, projectId, '12 Example Lane']);
}
const appsOf = async (id) => (await ent.appRows(id)).map((r) => `${r.app}:${r.status}:${r.source}`).sort();

test('pm is the sixth app: key, label, home; internal has it, the customer plan bundles do not', () => {
  assert.deepEqual(ent.APP_KEYS, ['seo', 'crm', 'field', 'concierge', 'books', 'pm']);
  assert.deepEqual(APPS, ent.APP_KEYS);
  assert.equal(ent.APP_LABELS.pm, 'Property Management');
  assert.equal(appHome('pm'), '/pm/home');
  assert.deepEqual(PLANS.internal.apps, ent.APP_KEYS);
  assert.deepEqual(PLANS.free.apps, ['seo'], 'the free bundle is seo only; no customer bundle carries pm');
  for (const p of ['free', 'pro', 'agency']) assert.ok(!PLANS[p].apps.includes('pm'), `${p} bundle has no pm`);
  assert.ok(ent.fallbackApps('internal').has('pm'));
  assert.ok(!ent.fallbackApps('pro').has('pm'));
});

test('signup: a customer workspace gets no pm row; an internal one gets all six, in APP_KEYS order', async () => {
  const pro = await createWorkspaceWithOwner({ email: 'pro@example.com', password: 'longenough123', workspaceName: 'Pro Co', plan: 'pro' });
  assert.deepEqual((await ent.appRows(pro.workspaceId)).map((r) => r.app), ['seo', 'crm', 'field']);
  const int = await createWorkspaceWithOwner({ email: 'int@example.com', password: 'longenough123', workspaceName: 'Int Co', plan: 'internal' });
  assert.deepEqual((await ent.appRows(int.workspaceId)).map((r) => r.app), ent.APP_KEYS, 'appRows orders every key, pm last');
  assert.ok((await ent.appRows(int.workspaceId)).every((r) => r.source === 'internal' && r.status === 'active'));
});

test('billing: a rankhub-pm product turns pm on for its subscription; its cancel locks pm and the legacy re-assert leaves it off (review focus 3)', async () => {
  const ev = (o) => ({ eventId: 'pm-1', customerId: 'c-pm', subscriptionId: 'sub-pm', email: 'buyer-pm@example.com', plan: 'pro', action: 'purchase', occurredAt: '2026-10-01T00:00:00.000Z', ...o });
  const a = await applyBillingEvent(ev({ product: 'rankhub-pm' }));
  const pm = (await ent.appRows(a.workspaceId)).find((r) => r.app === 'pm');
  assert.deepEqual([pm.status, pm.source, pm.subscription_id], ['active', 'billing', 'sub-pm']);
  assert.ok((await ent.appsFor(a.workspaceId)).has('pm'));
  await applyBillingEvent(ev({ eventId: 'pm-2', action: 'cancel', occurredAt: '2026-10-02T00:00:00.000Z' }));
  const after = (await ent.appRows(a.workspaceId)).find((r) => r.app === 'pm');
  assert.deepEqual([after.status, after.subscription_id], ['canceled', 'sub-pm'], 'the cancel locks pm');
  assert.ok(!(await ent.appsFor(a.workspaceId)).has('pm'), 'pm is in no customer plan bundle, so the re-assert never turns it back on');
});

test('migration 235: pm for every workspace with properties and every internal workspace; a row-less one keeps its legacy apps; replay is a no-op (review focus 2)', async () => {
  const withProps = await bareWs('free'); await ent.setWorkspaceApps(withProps, ['seo', 'crm', 'field'], { source: 'legacy' }); await addProperty(withProps);
  const plain = await bareWs('pro'); await ent.setWorkspaceApps(plain, ['seo', 'crm', 'field'], { source: 'legacy' });
  const internal = await bareWs('internal'); await ent.setWorkspaceApps(internal, ['seo', 'crm', 'field', 'concierge', 'books'], { source: 'internal' });
  const bare = await bareWs('pro'); await addProperty(bare);
  const internalBare = await bareWs('internal');
  const sql = fs.readFileSync(new URL('../migrations/235_pm_app.sql', import.meta.url), 'utf8');
  assert.match(sql, /^-- resumable$/m);
  assert.doesNotMatch(sql, /CHARACTER SET|COLLATE/i);
  const data = sql.split('\n').filter((l) => /^INSERT/.test(l));
  assert.equal(data.length, 3, 'three one-line INSERT IGNORE statements');
  assert.ok(data.every((s) => s.startsWith('INSERT IGNORE INTO workspace_apps ')));
  for (const s of data) await q(s);
  for (const s of data) await q(s); // replay
  assert.deepEqual(await appsOf(withProps), ['crm:active:legacy', 'field:active:legacy', 'pm:active:legacy', 'seo:active:legacy']);
  assert.deepEqual(await appsOf(plain), ['crm:active:legacy', 'field:active:legacy', 'seo:active:legacy'], 'no properties, not internal: no pm');
  assert.deepEqual(await appsOf(internal), ['books:active:internal', 'concierge:active:internal', 'crm:active:internal', 'field:active:internal', 'pm:active:internal', 'seo:active:internal']);
  assert.deepEqual(await appsOf(bare), ['crm:active:legacy', 'field:active:legacy', 'pm:active:legacy', 'seo:active:legacy'], 'a row-less workspace with properties gets its legacy bundle and pm, never pm alone');
  assert.deepEqual(await appsOf(internalBare), [], 'an internal workspace with no rows keeps reading the fallback');
  assert.ok((await ent.appsFor(internalBare)).has('pm'));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM workspace_apps')).n), 4 + 3 + 6 + 4);
});

test('PM shell: its top bar and skin exist, a rail icon, and Simple mode keeps the rail, the back link and the project on the tabs', () => {
  assert.ok(fs.existsSync(new URL('views/partials/topbar-pm.ejs', root)), 'layout.ejs includes topbar-<app>.ejs for every app');
  assert.match(read('public/skin-pm.css'), /:root\[data-app="pm"\]/);
  assert.equal(TOOLKIT_ICONS.pm, 'home');
  const simple = read('public/app.css').split('\n').filter((l) => l.includes('body[data-mode="simple"]:not(.classic-unified, [data-app="crm"]'));
  assert.equal(simple.length, 4);
  assert.ok(simple.every((l) => l.includes('[data-app="field"], [data-app="pm"])')), 'Simple mode keeps the PM rail, like CRM and Field');
  assert.match(read('views/partials/page-head.ejs'), /\['seo', 'crm', 'field', 'pm', 'books', 'concierge'\]\.includes\(app\)/);
  assert.match(read('views/partials/bottom-nav.ejs'), /\(app === 'field' \|\| app === 'pm'\) && mnProj/);
});

test('PM phone tabs: Properties, Maintenance, Turns, Leases; a detail page lights its list tab; none without the app', () => {
  const nav = mobileNav({ app: 'pm', apps: new Set(['pm']) });
  assert.equal(nav.app, 'pm');
  assert.deepEqual(nav.tabs.map((t) => [t.label, t.href]), [['Properties', '/pm/properties'], ['Maintenance', '/pm/maintenance'], ['Turns', '/pm/turns'], ['Leases', '/pm/leases']]);
  assert.deepEqual(mobileNav({ app: 'pm', currentPath: '/pm/unit' }).tabs.map((t) => t.current), [true, false, false, false]);
  assert.deepEqual(mobileNav({ app: 'pm', currentPath: '/pm/maintenance-request' }).tabs.map((t) => t.current), [false, true, false, false]);
  assert.deepEqual(mobileNav({ app: 'pm', currentPath: '/pm/inspection' }).tabs.map((t) => t.current), [false, false, true, false]);
  assert.deepEqual(mobileNav({ app: 'pm', currentPath: '/pm/rent-roll' }).tabs.map((t) => t.current), [false, false, false, true]);
  const none = mobileNav({ app: 'pm', apps: new Set(['seo', 'crm', 'field']) });
  assert.deepEqual([none.tabs, none.groups], [[], []], 'no PM tabs or More links without the app');
});

test('the pm toolkit holds the thirteen moved property pages in four sections, then the RF7 Listings section; Field lists none of them; the old keys resolve', () => {
  const tk = findToolkit('pm');
  assert.ok(tk, 'pm toolkit exists');
  assert.deepEqual([tk.app, tk.title], ['pm', 'Property Management']);
  assert.deepEqual(toolkitsFor('pm').map((t) => t.key), ['pm']);
  assert.deepEqual(tk.sections.map((s) => s.title), ['Properties', 'Maintenance', 'Inspections and turns', 'Leases', 'Listings']);
  assert.deepEqual(tk.sections.flatMap((s) => s.tools.map((t) => t.slug)), [...PM_PAGES, 'listing-prep', 'showings', 'offers', 'tours', 'keys', 'listing-photos' /* 2026-11-01, owner workspace only */], 'RF7 pages never lived at /field/, so PM_MOVED stays thirteen');
  const fieldSlugs = findToolkit('field').sections.flatMap((s) => s.tools.map((t) => t.slug));
  for (const s of PM_PAGES) {
    assert.ok(!fieldSlugs.includes(s), `Field no longer lists ${s}`);
    assert.equal(canonicalKey(`field/${s}`), `pm/${s}`);
    assert.ok(getTool(`pm/${s}`), `pm/${s} has a handler`);
    assert.equal(getTool(`field/${s}`), getTool(`pm/${s}`), `field/${s} is an alias of pm/${s}`);
  }
  assert.equal(Object.keys(PM_MOVED).length, 13);
  assert.ok(!findToolkit('field').sections.some((s) => s.title === 'Property management'));
  assert.ok(allTools().every((t) => t.toolkit !== 'field' || !PM_PAGES.includes(t.slug)));
  assert.deepEqual([...JOB_ENGINE_TOOLKITS].sort(), ['field', 'pm']);
  for (const p of ['/pm/property', '/pm/unit', '/pm/maintenance-request', '/pm/inspection', '/pm/lease']) assert.ok(NAV_EXCLUDED.has(p), `${p} needs an id: never in phone nav`);
  assert.deepEqual(mobileNav({ app: 'pm', apps: new Set(['pm']) }).groups.map((g) => [g.title, g.links.map((l) => l.href)]), [
    ['Properties', ['/pm/properties', '/pm/units']],
    ['Maintenance', ['/pm/maintenance', '/pm/approvals']],
    ['Inspections and turns', ['/pm/inspections', '/pm/turns']],
    ['Leases', ['/pm/leases', '/pm/rent-roll']],
    ['Listings', ['/pm/listing-prep', '/pm/showings', '/pm/offers', '/pm/tours', '/pm/keys']],
  ]);
  assert.ok(!mobileNav({ app: 'field' }).groups.some((g) => g.links.some((l) => /^\/(field|pm)\/(properties|units|maintenance|approvals|inspections|turns|leases|rent-roll)$/.test(l.href))), 'the Field More sheet lists no property page');
});

test('a workspace without pm: every /pm page is the locked page (403), JSON is 403 app pm, a POST on the new or the old URL writes nothing; Field still opens', async () => {
  const t = await tenant('nopm@example.com', { apps: [] });
  for (const s of PM_PAGES) {
    const r = await t.b.get(`/pm/${s}?project=${t.projectId}`);
    assert.equal(r.statusCode, 403, s);
    assert.match(r.body, /Property Management is not enabled/, s);
  }
  let r = await t.b.get(`/pm/properties?format=json&project=${t.projectId}`);
  assert.equal(r.statusCode, 403);
  assert.deepEqual([r.json().error, r.json().app], ['app_not_enabled', 'pm']);
  r = await t.b.post(`/pm/properties?format=json&project=${t.projectId}`, { action: 'create', name: 'Locked House' });
  assert.equal(r.statusCode, 403);
  r = await t.b.post(`/field/properties?format=json&project=${t.projectId}`, { action: 'create', name: 'Old URL House' });
  assert.equal(r.statusCode, 403, 'the old URL is gated by the app the page now belongs to');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_properties')).n), 0);
  assert.equal((await t.b.get('/pm')).statusCode, 403, 'the app entry route is gated too');
  assert.equal((await t.b.get(`/field/board?project=${t.projectId}`)).statusCode, 200, 'Field itself is untouched');
});

test('every old /field/<page> URL answers 301 to /pm/<page> with its query; JSON and a form POST on the old URL still work', async () => {
  const t = await tenant('moved@example.com');
  for (const s of PM_PAGES) {
    const r = await t.b.get(`/field/${s}?project=${t.projectId}&id=7&tab=x`);
    assert.equal(r.statusCode, 301, s);
    assert.equal(r.headers.location, `/pm/${s}?project=${t.projectId}&id=7&tab=x`, s);
  }
  for (const s of ['properties', 'units', 'maintenance', 'approvals', 'inspections', 'turns', 'leases', 'rent-roll']) {
    const r = await t.b.get(`/pm/${s}?project=${t.projectId}`);
    assert.equal(r.statusCode, 200, `${s}: ${r.body.slice(0, 200)}`);
    assert.match(r.body, /<body[^>]*data-app="pm"/, `${s} renders in the PM shell`);
  }
  assert.equal((await t.b.get(`/field/properties?format=json&project=${t.projectId}`)).statusCode, 200, 'JSON on the old URL answers in place');
  const saved = await t.b.post(`/field/properties?project=${t.projectId}`, { action: 'create', name: '12 Example Lane' });
  assert.equal(saved.statusCode, 302, 'a form posted from a tab opened before the move still saves');
  assert.match(saved.headers.location, /^\/pm\/property\?project=\d+&id=\d+&saved=create$/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_properties WHERE workspace_id=?', [t.workspaceId])).n), 1);
  const evil = await t.b.get('/field/properties?next=https://evil.example/');
  assert.match(evil.headers.location, /^\/pm\/properties\?/, 'a redirect never leaves the site');
});

test('pm without Field: PM pages open, old URLs move to /pm instead of the Field lock, and a Field job link answers the Field locked page (review focus 1)', async () => {
  const t = await tenant('pmonly@example.com');
  await ent.setWorkspaceApps(t.workspaceId, ['field'], { status: 'canceled', source: 'owner' });
  assert.equal((await t.b.get(`/pm/properties?project=${t.projectId}`)).statusCode, 200);
  const r = await t.b.get(`/field/properties?project=${t.projectId}`);
  assert.equal(r.statusCode, 301);
  assert.equal(r.headers.location, `/pm/properties?project=${t.projectId}`);
  const job = await t.b.get(`/field/job?project=${t.projectId}&job=1`);
  assert.equal(job.statusCode, 403);
  assert.match(job.body, /Field is not enabled/);
});

test('an assigned-only role naming a job it may not see on a PM page gets 404 before the handler (BUG-002 gate, as on Field; review focus 4)', async () => {
  const t = await tenant('gate@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Walk In', type: 'Repair' });
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', 'x', 'Pat Example', 'member']);
  const role = await team.createRole(t.scope, { name: 'Crew PM', permissions: ['properties.view', 'jobs.assigned_only'] });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  const b = createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` });
  const r = await b.get(`/pm/properties?format=json&project=${t.projectId}&job=${job.id}`);
  assert.equal(r.statusCode, 404, r.body.slice(0, 200));
  assert.match(r.body, /Job not found/);
  assert.equal((await b.get(`/pm/properties?format=json&project=${t.projectId}`)).statusCode, 200, 'without a job id the page answers');
});

test('REST: writing a PM record needs the write scope, like CRM and Field records; a run-only key is refused (review focus 5)', async () => {
  const t = await tenant('scope@example.com');
  const key = async (scopes) => (await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: scopes.join('+'), scopes })).raw;
  const runOnly = await key(['read', 'run']);
  const writer = await key(['read', 'run', 'write']);
  const reader = await key(['read']);
  const call = (raw, tool, body) => app.inject({ method: 'POST', url: `/api/v1/tools/${tool}`, headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  const create = { project: t.projectId, run: true, params: { action: 'create', name: '12 Example Lane' } };
  let r = await call(runOnly, 'pm/properties', create);
  assert.equal(r.statusCode, 403, r.body.slice(0, 200));
  assert.equal(r.json().error, 'permission_denied');
  r = await call(runOnly, 'field/properties', create);
  assert.equal(r.statusCode, 403, 'the old tool name is a write too');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_properties')).n), 0);
  r = await call(writer, 'pm/properties', create);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_properties')).n), 1);
  r = await call(reader, 'pm/properties', { project: t.projectId });
  assert.equal(r.statusCode, 200, 'a read stays read-scoped');
});

test('the Field JSON/CSV money net covers pm: a pm handler that leaks an amount reaches neither /pm/<page>?format=json nor REST for a role without money.view (review fix)', async () => {
  const t = await tenant('net@example.com');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'viewer@example.com', 'x', 'Pat Example', 'member']);
  const role = await team.createRole(t.scope, { name: 'PM viewer', permissions: ['properties.view'] });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  const viewer = createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` });
  const reg = getTool('pm/properties');
  const real = reg.handler;
  // A future pm handler that forgets to mask: every figure here is a made-up test amount.
  reg.handler = async () => ({ state: 'ok', extra: { amount_cents: 5000 }, kpis: [{ label: 'Rent due', value: '$1,200' }],
    tables: [{ title: 'Leaky', columns: [{ key: 'name', label: 'Name' }, { key: 'rent_cents', label: 'Rent', kind: 'usd' }], rows: [{ name: 'Unit A', rent_cents: 120000 }] }] });
  try {
    const owner = (await t.b.get(`/pm/properties?format=json&project=${t.projectId}`)).json();
    assert.equal(owner.extra.amount_cents, 5000, 'the owner (money.view) sees the stub amount: the stub is in place');
    const page = await viewer.get(`/pm/properties?format=json&project=${t.projectId}`);
    assert.equal(page.statusCode, 200, page.body.slice(0, 200));
    assert.doesNotMatch(page.body, /120000|5000|\$1,200/, 'the page JSON carries no amount');
    assert.equal(page.json().extra.money_hidden, true);
    const raw = (await createKey({ workspaceId: t.workspaceId, userId: u.insertId, name: 'viewer', scopes: ['read'] })).raw;
    const r = await app.inject({ method: 'POST', url: '/api/v1/tools/pm/properties', headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }, payload: JSON.stringify({ project: t.projectId }) });
    assert.equal(r.statusCode, 200, r.body.slice(0, 200));
    assert.doesNotMatch(r.body, /120000|5000|\$1,200/, 'the REST reply carries no amount');
  } finally { reg.handler = real; }
});

test('REST and MCP: field/<page> runs pm/<page>; the tool list names only pm/<page>; without pm both names are 403 app pm', async () => {
  const t = await tenant('alias@example.com');
  const raw = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'k', scopes: ['read'] })).raw;
  const H = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' };
  for (const s of PM_PAGES) {
    const r = await app.inject({ method: 'POST', url: `/api/v1/tools/field/${s}`, headers: H, payload: JSON.stringify({ project: t.projectId }) });
    assert.equal(r.statusCode, 200, `field/${s}: ${r.body.slice(0, 200)}`);
  }
  const keys = (await app.inject({ method: 'GET', url: '/api/v1/tools', headers: H })).json().tools.map((x) => x.key);
  for (const s of PM_PAGES) {
    assert.ok(keys.includes(`pm/${s}`), `pm/${s} listed`);
    assert.ok(!keys.includes(`field/${s}`), `field/${s} not listed (alias only)`);
  }
  assert.match(MCP_TOOLS.find((x) => x.name === 'list_tools').description, /Property Management/);
  await ent.setWorkspaceApps(t.workspaceId, ['pm'], { status: 'canceled', source: 'owner' });
  for (const name of ['pm/properties', 'field/properties']) {
    const r = await app.inject({ method: 'POST', url: `/api/v1/tools/${name}`, headers: H, payload: JSON.stringify({ project: t.projectId }) });
    assert.equal(r.statusCode, 403, name);
    assert.deepEqual([r.json().error, r.json().app], ['app_not_enabled', 'pm'], name);
  }
});

test('switcher and Settings › Apps: Property Management is a link for a pm workspace and a lock otherwise; an internal owner switches it', async () => {
  const off = await tenant('pm-off@example.com', { apps: [] });
  let r = await off.b.get(`/field/board?project=${off.projectId}`);
  assert.match(r.body, /<a class="app-link locked" href="\/settings\/apps"[^>]*>Property Management/);
  assert.doesNotMatch(r.body, /href="\/pm\//, 'no link into /pm without the app');
  const on = await tenant('pm-on@example.com');
  r = await on.b.get(`/field/board?project=${on.projectId}`);
  assert.match(r.body, /<a class="app-link" href="\/pm\/home"[^>]*>Property Management/);
  const cards = await on.b.get('/settings/apps');
  assert.match(cards.body, /<h3[^>]*>Property Management<\/h3>/);
  assert.match(cards.body, /RankHub is six apps on one login/);
  const int = await tenant('pm-int@example.com', { plan: 'internal', apps: [] });
  r = await int.b.post('/settings/apps', { toggle: 'pm', on: '0' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  assert.equal((await ent.appRows(int.workspaceId)).find((x) => x.app === 'pm').status, 'canceled');
  assert.equal((await int.b.get(`/pm/properties?project=${int.projectId}`)).statusCode, 403);
  await int.b.post('/settings/apps', { toggle: 'pm', on: '1' });
  assert.equal((await int.b.get(`/pm/properties?project=${int.projectId}`)).statusCode, 200);
});

test('screenshot labels, billing docs, the pending list, What\'s new and STATE name the /pm pages and the pm app', () => {
  const shot = read('scripts/shot.mjs');
  for (const s of ['properties', 'maintenance', 'approvals', 'inspections', 'turns', 'leases', 'rent-roll']) assert.ok(shot.includes(`'/pm/${s}'`), `shot.mjs shoots /pm/${s}`);
  assert.doesNotMatch(shot, /'\/field\/(properties|maintenance|approvals|inspections|turns|leases|rent-roll)'/);
  const billing = read('docs/SAAS-BILLING.md');
  assert.match(billing, /`concierge`, `books`, `pm`\)/);
  assert.match(billing, /BILLING_PM_CHECKOUT_URL/);
  assert.match(read('docs/project/PENDING-MARCOS.md'), /rankhub-pm/);
  assert.match(read('docs/CHANGELOG-field.md'), /Property management moved to its own app/);
  assert.match(read('docs/project/STATE.md'), /^## 2026-10-12 — Property Management becomes its own app/m);
});
