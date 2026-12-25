// SEO indexing (IndexNow submit and Search Console URL Inspection) against the database. Network is stubbed at the
// engine seams (IN.deps, UI.deps, the Google http argument): nothing leaves the test process.
// The flags are read when config and the menu load, so they are set before any import (this file runs in its own process).
process.env.SEO_INDEXNOW = '1';
process.env.SEO_URL_INSPECTION = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const IN = await import('../src/engines/indexnow.js');
const UI = await import('../src/engines/url-inspection.js');
const google = await import('../src/integrations/google.js');
const { getTool } = await import('../src/tools/registry.js');
await import('../src/tools/seo-indexnow.js');
await import('../src/tools/seo-url-inspection.js');
const { permissionFor } = await import('../src/security.js');

let app;
const savedSeo = { ...config.seo };
const realIN = { ...IN.deps };
const realUI = { ...UI.deps };
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (u) => { throw new Error(`network call in test: ${String(u?.url || u)}`); };
});
after(async () => {
  globalThis.fetch = undefined;
  Object.assign(config.seo, savedSeo);
  Object.assign(IN.deps, realIN);
  Object.assign(UI.deps, realUI);
  await app?.close();
  await closePool();
});
beforeEach(async () => {
  await resetTables();
  Object.assign(config.seo, { indexnow: true, urlInspection: true, urlInspectionDaily: 400 });
  Object.assign(IN.deps, realIN);
  Object.assign(UI.deps, realUI);
});

const DOMAIN = 'crr-indexing-test.com';

async function signup(email, workspace) {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'Indexing', workspace } });
  return cookieFrom(res);
}
async function makeProject(cookie, domain, name) {
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain, name, location_code: '1017874' } });
  return one('SELECT id, workspace_id AS workspaceId, domain, name FROM projects WHERE domain = ? ORDER BY id DESC LIMIT 1', [domain]);
}

// Two workspaces; the first has two projects (for the same-workspace isolation check).
async function fixture() {
  const cookieA = await signup('indexing-a@example.com', 'Indexing A');
  const cookieB = await signup('indexing-b@example.com', 'Indexing B');
  // Free allows one project; the fixture needs two in one workspace.
  await q("UPDATE workspaces SET plan = 'agency'");
  const p1 = await makeProject(cookieA, DOMAIN, 'CRR');
  const p2 = await makeProject(cookieA, 'second-indexing-test.com', 'Second');
  const pb = await makeProject(cookieB, 'other-indexing-test.com', 'Other');
  const a = { workspaceId: p1.workspaceId, projectId: p1.id };
  const sameWsOther = { workspaceId: p2.workspaceId, projectId: p2.id };
  const otherWs = { workspaceId: pb.workspaceId, projectId: pb.id };
  return { a, sameWsOther, otherWs, project: p1, workspaceId: p1.workspaceId, cookieA };
}

const authFor = (role) => ({ kind: 'session', user: { id: 1, role }, scopes: [] });
function ctxFor({ fx, method = 'GET', query = {}, role = 'owner', scope = fx.a, project = fx.project }) {
  return {
    req: { method, query, url: '/seo/x', auth: authFor(role) },
    workspace: { id: scope.workspaceId },
    project: { id: scope.projectId, domain: project.domain, name: project.name },
    user: { id: 1 },
    plan: {},
  };
}

test('IndexNow key: made once per project, kept, and in the protocol shape', async () => {
  const fx = await fixture();
  const first = await IN.ensureKey(fx.a);
  assert.equal(first.created, true);
  assert.ok(IN.KEY_RX.test(first.key_value));
  const again = await IN.ensureKey(fx.a);
  assert.equal(again.created, false);
  assert.equal(again.key_value, first.key_value);
  assert.equal(await IN.getKey(fx.sameWsOther), null, 'another project has no key');
  assert.equal(await IN.getKey(fx.otherWs), null, 'another workspace has no key');
});

test('IndexNow submit: one POST per host with only own-domain URLs; every host is logged with the engine status', async () => {
  const fx = await fixture();
  const key = (await IN.ensureKey(fx.a)).key_value;
  const posts = [];
  IN.deps.keyFetch = async () => new Response(key, { status: 200 });
  IN.deps.fetch = async (endpoint, init) => { posts.push({ endpoint, body: JSON.parse(init.body) }); return new Response('', { status: 200 }); };
  const r = await IN.submit({ ...fx.a, userId: 1 }, {
    domain: DOMAIN,
    urls: ['https://crr-indexing-test.com/roof', 'https://www.crr-indexing-test.com/gutters', 'https://elsewhere.org/x', 'https://crr-indexing-test.com/roof#again'],
  });
  assert.equal(r.ok, true);
  assert.equal(posts.length, 2, 'one POST per host');
  for (const p of posts) {
    assert.equal(p.endpoint, 'https://www.bing.com/indexnow');
    assert.equal(p.body.key, key);
    assert.ok(p.body.urlList.every((u) => u.includes('crr-indexing-test.com')));
  }
  const rows = await q('SELECT host, status_code, outcome, url_count, endpoint FROM seo_indexnow_log WHERE workspace_id = ? AND project_id = ? ORDER BY host', [fx.a.workspaceId, fx.a.projectId]);
  assert.deepEqual(rows.map((x) => [x.host, x.status_code, x.outcome, x.url_count]), [
    ['crr-indexing-test.com', 200, 'submitted', 1],
    ['www.crr-indexing-test.com', 200, 'submitted', 1],
  ]);
  assert.ok(r.rejected.some((x) => x.reason === 'not on crr-indexing-test.com'));
});

test('IndexNow submit: a host whose key file is missing is never sent to an engine, and the refusal is logged', async () => {
  const fx = await fixture();
  await IN.ensureKey(fx.a);
  let posts = 0;
  IN.deps.keyFetch = async () => new Response('nope', { status: 404 });
  IN.deps.fetch = async () => { posts += 1; return new Response('', { status: 200 }); };
  const r = await IN.submit({ ...fx.a, userId: 1 }, { domain: DOMAIN, urls: ['https://crr-indexing-test.com/a'] });
  assert.equal(r.ok, true);
  assert.equal(posts, 0);
  assert.equal(r.hosts[0].outcome, 'refused');
  const row = await one('SELECT outcome, status_code, message FROM seo_indexnow_log WHERE workspace_id = ? AND project_id = ?', [fx.a.workspaceId, fx.a.projectId]);
  assert.equal(row.outcome, 'refused');
  assert.equal(row.status_code, null);
  assert.match(row.message, /No key file/);
  const check = await IN.getKey(fx.a);
  assert.equal(check.check_status, 'missing');
});

test('IndexNow submit: a 429 from one engine moves to the next, and the log names the engine that answered', async () => {
  const fx = await fixture();
  const key = (await IN.ensureKey(fx.a)).key_value;
  const hit = [];
  IN.deps.keyFetch = async () => new Response(key, { status: 200 });
  IN.deps.fetch = async (endpoint) => { hit.push(endpoint); return new Response('', { status: endpoint.includes('bing') ? 429 : 200 }); };
  await IN.submit({ ...fx.a, userId: 1 }, { domain: DOMAIN, urls: ['https://crr-indexing-test.com/a'] });
  assert.deepEqual(hit, ['https://www.bing.com/indexnow', 'https://yandex.com/indexnow']);
  const row = await one('SELECT endpoint, status_code, outcome FROM seo_indexnow_log WHERE workspace_id = ? AND project_id = ?', [fx.a.workspaceId, fx.a.projectId]);
  assert.equal(row.endpoint, 'https://yandex.com/indexnow');
  assert.equal(row.status_code, 200);
  assert.equal(row.outcome, 'submitted');
});

test('IndexNow submit: one press per project per minute, and a refused press still counts', async () => {
  const fx = await fixture();
  const key = (await IN.ensureKey(fx.a)).key_value;
  let posts = 0;
  IN.deps.keyFetch = async () => new Response(key, { status: 200 });
  IN.deps.fetch = async () => { posts += 1; return new Response('', { status: 202 }); };
  const first = await IN.submit({ ...fx.a, userId: 1 }, { domain: DOMAIN, urls: ['https://crr-indexing-test.com/a'] });
  assert.equal(first.ok, true);
  const second = await IN.submit({ ...fx.a, userId: 1 }, { domain: DOMAIN, urls: ['https://crr-indexing-test.com/b'] });
  assert.equal(second.ok, false);
  assert.match(second.message, /minute/);
  assert.equal(posts, 1);
});

test('IndexNow submit: rows and keys never cross a workspace or a project', async () => {
  const fx = await fixture();
  const key = (await IN.ensureKey(fx.a)).key_value;
  IN.deps.keyFetch = async () => new Response(key, { status: 200 });
  IN.deps.fetch = async () => new Response('', { status: 200 });
  await IN.submit({ ...fx.a, userId: 1 }, { domain: DOMAIN, urls: ['https://crr-indexing-test.com/a'] });
  assert.equal((await IN.recentLog(fx.a)).length, 1);
  assert.equal((await IN.recentLog(fx.sameWsOther)).length, 0, 'other project of the same workspace sees no log');
  assert.equal((await IN.recentLog(fx.otherWs)).length, 0, 'other workspace sees no log');
  // The second project's domain takes only its own URLs: the first project's URL is refused, nothing is posted.
  let posts = 0;
  IN.deps.fetch = async () => { posts += 1; return new Response('', { status: 200 }); };
  const sent = await IN.submit({ ...fx.sameWsOther, userId: 1 }, { domain: 'second-indexing-test.com', urls: [`https://${DOMAIN}/a`] });
  assert.equal(sent.ok, false);
  assert.equal(posts, 0, 'a URL of another domain is never posted');
});

test('IndexNow send is a publish: a member is refused, an owner gets the gate before the send', async () => {
  const fx = await fixture();
  const key = (await IN.ensureKey(fx.a)).key_value;
  let posts = 0;
  IN.deps.keyFetch = async () => new Response(key, { status: 200 });
  IN.deps.fetch = async () => { posts += 1; return new Response('', { status: 200 }); };
  const h = getTool('seo/indexnow').handler;
  const urls = 'https://crr-indexing-test.com/a\nhttps://crr-indexing-test.com/b';
  const memberSend = await h(ctxFor({ fx, method: 'POST', role: 'member', query: { action: 'publish-indexnow', urls, confirm: '1' } }));
  assert.match(memberSend.flash, /Only an owner or admin/);
  assert.equal(posts, 0);
  const gate = await h(ctxFor({ fx, method: 'POST', query: { action: 'publish-indexnow', urls } }));
  assert.equal(gate.extra.gate.count, 2);
  assert.equal(posts, 0, 'nothing sent before confirm');
  const sent = await h(ctxFor({ fx, method: 'POST', query: { action: 'publish-indexnow', urls, confirm: '1' } }));
  assert.match(sent.redirect, /sent=/);
  assert.equal(posts, 1);
});

test('IndexNow POST actions are classed by the security rules: send is publish, key create is write', () => {
  const req = (action) => ({ url: '/seo/indexnow?project=1', method: 'POST', query: { action }, body: { action } });
  assert.equal(permissionFor(req('publish-indexnow')), 'publish');
  assert.equal(permissionFor(req('create-indexnow-key')), 'write');
  assert.equal(permissionFor({ ...req('check-indexnow-key'), query: { action: 'check-indexnow-key', run: '1' } }), 'run');
});

test('URL Inspection: the first press asks Google, a second press serves the stored answer and makes no call', async () => {
  const fx = await fixture();
  await google.saveConnector(fx.a.workspaceId, { refresh_token: 'r-test', access_token: 'a-test', expires_at: Date.now() + 3600e3, sites: [{ url: `sc-domain:${DOMAIN}`, permission: 'siteOwner' }] });
  await q('INSERT INTO google_project_targets (workspace_id, project_id, property_id, site_url) VALUES (?, ?, ?, ?)', [fx.a.workspaceId, fx.a.projectId, null, `sc-domain:${DOMAIN}`]);
  let calls = 0;
  UI.deps.inspect = async () => {
    calls += 1;
    return { indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed', lastCrawlTime: '2026-11-10T08:00:00Z', googleCanonical: `https://${DOMAIN}/roof` }, mobileUsabilityResult: { verdict: 'PASS' } };
  };
  const first = await UI.inspect(fx.a, { domain: DOMAIN, urls: [`https://${DOMAIN}/roof`] });
  assert.equal(first.state, 'ok');
  assert.equal(first.results[0].summary.verdict, 'PASS');
  assert.equal(first.results[0].cached, false);
  assert.equal(calls, 1);
  const second = await UI.inspect(fx.a, { domain: DOMAIN, urls: [`https://${DOMAIN}/roof`] });
  assert.equal(second.results[0].cached, true);
  assert.equal(calls, 1, 'no second call to Google');
  const reload = await UI.readToday(fx.a, [`https://${DOMAIN}/roof`]);
  assert.equal(reload[0].cached, true);
  assert.equal(calls, 1);
  assert.equal(await UI.usedToday(fx.a, UI.utcDay()), 1);
});

test('URL Inspection: the per-project daily quota stops calls, and a failed call still uses a unit', async () => {
  const fx = await fixture();
  await google.saveConnector(fx.a.workspaceId, { refresh_token: 'r-test', access_token: 'a-test', expires_at: Date.now() + 3600e3, sites: [{ url: `sc-domain:${DOMAIN}`, permission: 'siteOwner' }] });
  await q('INSERT INTO google_project_targets (workspace_id, project_id, property_id, site_url) VALUES (?, ?, ?, ?)', [fx.a.workspaceId, fx.a.projectId, null, `sc-domain:${DOMAIN}`]);
  config.seo.urlInspectionDaily = 2;
  let calls = 0;
  UI.deps.inspect = async () => { calls += 1; if (calls === 2) throw Object.assign(new Error('x'), { statusCode: 403 }); return { indexStatusResult: { verdict: 'PASS' } }; };
  const r = await UI.inspect(fx.a, { domain: DOMAIN, urls: [`https://${DOMAIN}/1`, `https://${DOMAIN}/2`, `https://${DOMAIN}/3`] });
  assert.equal(calls, 2, 'the third URL never reaches Google');
  assert.equal(r.results[0].summary.verdict, 'PASS');
  assert.equal(r.results[1].code, 'denied');
  assert.match(r.results[1].error, /denied access/);
  assert.equal(r.results[2].code, 'quota');
  assert.match(r.results[2].error, /Daily limit reached/);
  assert.equal(await UI.usedToday(fx.a, UI.utcDay()), 2);
});

test('URL Inspection: a URL off the domain or off the property is refused before any call and uses no quota', async () => {
  const fx = await fixture();
  await google.saveConnector(fx.a.workspaceId, { refresh_token: 'r-test', access_token: 'a-test', expires_at: Date.now() + 3600e3, sites: [{ url: 'https://www.crr-indexing-test.com/', permission: 'siteOwner' }] });
  await q('INSERT INTO google_project_targets (workspace_id, project_id, property_id, site_url) VALUES (?, ?, ?, ?)', [fx.a.workspaceId, fx.a.projectId, null, 'https://www.crr-indexing-test.com/']);
  let calls = 0;
  UI.deps.inspect = async () => { calls += 1; return {}; };
  const r = await UI.inspect(fx.a, { domain: DOMAIN, urls: ['https://elsewhere.org/x', 'https://crr-indexing-test.com/not-under-www'] });
  assert.equal(calls, 0);
  assert.equal(r.results[0].code, 'off_domain');
  assert.equal(r.results[1].code, 'off_property');
  assert.equal(await UI.usedToday(fx.a, UI.utcDay()), 0);
});

test('URL Inspection: an unverified property answers as such and calls nothing', async () => {
  const fx = await fixture();
  await google.saveConnector(fx.a.workspaceId, { refresh_token: 'r-test', access_token: 'a-test', expires_at: Date.now() + 3600e3, sites: [{ url: `sc-domain:${DOMAIN}`, permission: 'siteUnverifiedUser' }] });
  await q('INSERT INTO google_project_targets (workspace_id, project_id, property_id, site_url) VALUES (?, ?, ?, ?)', [fx.a.workspaceId, fx.a.projectId, null, `sc-domain:${DOMAIN}`]);
  let calls = 0;
  UI.deps.inspect = async () => { calls += 1; return {}; };
  const r = await UI.inspect(fx.a, { domain: DOMAIN, urls: [`https://${DOMAIN}/a`] });
  assert.equal(r.state, 'unverified');
  assert.equal(calls, 0);
});

test('URL Inspection: stored answers are per workspace and per project', async () => {
  const fx = await fixture();
  await q('INSERT INTO seo_url_inspections (workspace_id, project_id, day, url_hash, inspected_url, result) VALUES (?, ?, ?, ?, ?, ?)',
    [fx.a.workspaceId, fx.a.projectId, UI.utcDay(), UI.urlHash(`https://${DOMAIN}/a`), `https://${DOMAIN}/a`, JSON.stringify({ verdict: 'PASS' })]);
  assert.equal((await UI.readToday(fx.a, [`https://${DOMAIN}/a`]))[0].cached, true);
  assert.equal((await UI.readToday(fx.sameWsOther, [`https://${DOMAIN}/a`]))[0].summary, null);
  assert.equal((await UI.readToday(fx.otherWs, [`https://${DOMAIN}/a`]))[0].summary, null);
});

test('URL Inspection: the wire request is the read-only urlInspection call, with the project property', async () => {
  const fx = await fixture();
  await google.saveConnector(fx.a.workspaceId, { refresh_token: 'r-test', access_token: 'a-test', expires_at: Date.now() + 3600e3, sites: [] });
  const seen = [];
  const http = async (url, init) => {
    seen.push({ url, method: init.method, auth: init.headers.Authorization, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ inspectionResult: { indexStatusResult: { verdict: 'NEUTRAL' } } }), { status: 200 });
  };
  const r = await google.inspectUrl(fx.a.workspaceId, { siteUrl: `sc-domain:${DOMAIN}`, inspectionUrl: `https://${DOMAIN}/roof`, http });
  assert.equal(r.indexStatusResult.verdict, 'NEUTRAL');
  assert.equal(seen[0].url, 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect');
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].auth, 'Bearer a-test');
  assert.deepEqual(seen[0].body, { inspectionUrl: `https://${DOMAIN}/roof`, siteUrl: `sc-domain:${DOMAIN}`, languageCode: 'en-US' });
});

test('URL Inspection page: a press renders its results with no redirect, and a reload makes no call to Google', async () => {
  const fx = await fixture();
  await google.saveConnector(fx.a.workspaceId, { refresh_token: 'r-test', access_token: 'a-test', expires_at: Date.now() + 3600e3, sites: [{ url: `sc-domain:${DOMAIN}`, permission: 'siteOwner' }] });
  await q('INSERT INTO google_project_targets (workspace_id, project_id, property_id, site_url) VALUES (?, ?, ?, ?)', [fx.a.workspaceId, fx.a.projectId, null, `sc-domain:${DOMAIN}`]);
  let calls = 0;
  UI.deps.inspect = async () => { calls += 1; return { indexStatusResult: { verdict: 'PASS', coverageState: 'Indexed' } }; };
  const h = getTool('seo/url-inspection').handler;
  const press = await h(ctxFor({ fx, method: 'POST', query: { action: 'inspect-url', run: '1', urls: `https://${DOMAIN}/roof` } }));
  assert.equal(press.redirect, undefined, 'no redirect carries URLs');
  assert.equal(calls, 1);
  assert.equal(press.tables[0].rows[0].source, 'Google now');
  assert.equal(press.tables[0].rows[0].verdict, 'PASS');
  const again = await h(ctxFor({ fx, method: 'POST', query: { action: 'inspect-url', run: '1', urls: `https://${DOMAIN}/roof` } }));
  assert.equal(calls, 1, 'reload-style re-press makes no call');
  assert.equal(again.tables[0].rows[0].source, 'stored today');
  const plain = await h(ctxFor({ fx, query: {} }));
  assert.equal(plain.tables.length, 0, 'a plain load shows no URL and calls nothing');
  assert.equal(calls, 1);
});

test('URL Inspection page: a URL over 2048 characters is refused plainly and nothing is called', async () => {
  const fx = await fixture();
  let calls = 0;
  UI.deps.inspect = async () => { calls += 1; return {}; };
  const long = `https://${DOMAIN}/${'a'.repeat(2100)}`;
  const vm = await getTool('seo/url-inspection').handler(ctxFor({ fx, method: 'POST', query: { action: 'inspect-url', run: '1', urls: long } }));
  assert.equal(vm.redirect, undefined);
  assert.match(vm.message, /2048 characters or fewer/);
  assert.equal(calls, 0);
});

test('URL Inspection page: the flash is built from fixed codes and never echoes a typed URL', async () => {
  const fx = await fixture();
  await google.saveConnector(fx.a.workspaceId, { refresh_token: 'r-test', access_token: 'a-test', expires_at: Date.now() + 3600e3, sites: [{ url: `sc-domain:${DOMAIN}`, permission: 'siteOwner' }] });
  await q('INSERT INTO google_project_targets (workspace_id, project_id, property_id, site_url) VALUES (?, ?, ?, ?)', [fx.a.workspaceId, fx.a.projectId, null, `sc-domain:${DOMAIN}`]);
  UI.deps.inspect = async () => ({});
  const typed = 'https://elsewhere-evil.example/<script>alert(1)</script>';
  const vm = await getTool('seo/url-inspection').handler(ctxFor({ fx, method: 'POST', query: { action: 'inspect-url', run: '1', urls: typed } }));
  assert.match(vm.flash, /not inspected: Not on the project domain/);
  assert.equal(vm.flash.includes('elsewhere-evil'), false);
  assert.equal(vm.flash.includes('<script>'), false);
});

test('IndexNow key check: ten a minute per project, the eleventh is refused and calls nothing', async () => {
  const fx = await fixture();
  const key = (await IN.ensureKey(fx.a)).key_value;
  let fetches = 0;
  IN.deps.keyFetch = async () => { fetches += 1; return new Response(key, { status: 200 }); };
  const h = getTool('seo/indexnow').handler;
  for (let n = 0; n < 10; n += 1) await h(ctxFor({ fx, method: 'POST', query: { action: 'check-indexnow-key', run: '1' } }));
  assert.equal(fetches, 10);
  const over = await h(ctxFor({ fx, method: 'POST', query: { action: 'check-indexnow-key', run: '1' } }));
  assert.match(over.flash, /Too many key checks/);
  assert.equal(fetches, 10, 'the refused check makes no request');
});

test('URL Inspection page: a viewer cannot press Inspect', async () => {
  const fx = await fixture();
  const perm = permissionFor({ url: '/seo/url-inspection?project=1', method: 'POST', query: { action: 'inspect-url', run: '1' }, body: {} });
  assert.equal(perm, 'run');
  const vm = await getTool('seo/url-inspection').handler(ctxFor({ fx, method: 'POST', role: 'viewer', query: { action: 'inspect-url', run: '1', urls: `https://${DOMAIN}/a` } }));
  assert.match(vm.message, /cannot run/);
});

test('pages: both tools render for an owner with the flags on, and the key press goes through the real route', async () => {
  const fx = await fixture();
  const b = createBrowser(app, { cookie: fx.cookieA });
  const page = await b.get(`/seo/indexnow?project=${fx.project.id}`);
  assert.equal(page.statusCode, 200, String(page.body).slice(0, 200));
  assert.match(page.body, /Key file/);
  const made = await b.post(`/seo/indexnow?project=${fx.project.id}`, { action: 'create-indexnow-key' });
  assert.equal(made.statusCode, 200);
  const key = await IN.getKey(fx.a);
  assert.ok(key, 'the key row exists');
  assert.match(made.body, new RegExp(key.key_value));
  const ui = await b.get(`/seo/url-inspection?project=${fx.project.id}`);
  assert.equal(ui.statusCode, 200, String(ui.body).slice(0, 200));
  assert.match(ui.body, /Inspect URLs/);
});
