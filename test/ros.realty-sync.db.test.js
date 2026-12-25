import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.REALTY_SPARK_REPLICATION = '1';
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { signSession, createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { saveProjectConnection } = await import('../src/connections.js');
const { realtyNetwork } = await import('../src/ros/realty-spark.js');
const { q, one, closePool } = await import('../src/db.js');
let app;
before(async () => { await resetTables(); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });

const path = '/ros/grow/realty';
const expiry = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
async function business(name) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: name + '@example.com', workspaceName: name, password: 'test-only-password' });
  await setWorkspaceApps(workspaceId, ['seo']);
  const projectId = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,'')", [workspaceId, name])).insertId;
  const browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
  const url = path + '?project=' + projectId + '&month=' + month;
  const post = body => browser.post(url + '&format=json', { project: projectId, ...body });
  const read = async () => { const res = await browser.get(url + '&format=json'); assert.equal(res.statusCode, 200, res.body.slice(0, 110)); return res.json(); };
  return { workspaceId, userId, projectId, post, read, browser, url };
}

const today = new Date().toISOString().slice(0, 10);
const month = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
const original = { action: 'refresh', licensed: '1', confirm: '1', publicNames: '1', zipCodes: '02108', source: 'Licensed Test', expiresOn: expiry, version: 'new' };
const token = 'synthetic-spark-for-test';
const connect = a => saveProjectConnection(a.workspaceId, a.projectId, 'spark', { token });
const item = (id, fields = {}) => ({
  ListingKey: 'L' + id, StandardStatus: 'Closed', ListingContractDate: month + '-01', CloseDate: month + '-05',
  ListingKeyNumeric: 123, ClosePrice: 300000, DaysOnMarket: 13, PostalCode: '02108', PropertyType: 'Residential', InternetEntireListingDisplayYN: true,
  ListOfficeName: 'Oak ' + (id % 5), BuyerOfficeName: 'West', ListAgentFullName: 'Ana Blue', UnparsedAddress: 'Private Lane', ...fields
});
const body = (rows, count = rows.length, next) => Response.json({ value: rows, '@odata.count': count, '@odata.nextLink': next });
const base = 'https://replication.sparkapi.com/Reso/OData/Property';
const next = key => base + '?%24skiptoken=' + key + '&%24top=250';
const run = async (a, opts = {}) => {
  const r = await a.post({ ...original, version: (await a.read()).version, ...opts });
  assert.equal(r.statusCode, 200, r.body.slice(0, 190)); return r.json();
};

test('only an explicit approved owner request contacts the saved project Spark account', async () => {
  const a = await business('guard'), other = await business('other');
  await connect(other);
  let calls = 0;
  realtyNetwork.fetch = async () => { calls++; throw Error('unexpected'); };
  assert.equal((await a.post(original)).statusCode, 409);
  await connect(a);
  for (const bad of [{ confirm: '' }, { licensed: '' }, { zipCodes: '12345 or 1 eq 1' }, { expiresOn: '2020-01-01' }, { source: 'https://bad.test' }, { zipCodes: '02108,02108' }]) {
    assert.equal((await a.post({ ...original, ...bad })).statusCode, 400);
  }
  process.env.REALTY_SPARK_REPLICATION = '0';
  assert.equal((await a.post(original)).statusCode, 403);
  process.env.REALTY_SPARK_REPLICATION = '1';
  assert.equal((await other.browser.get(a.url)).statusCode, 404);
  await q("UPDATE users SET role='admin' WHERE workspace_id=? AND id=?", [a.workspaceId, a.userId]);
  assert.equal((await a.post(original)).statusCode, 403);
  assert.equal(calls, 0);
});

test('exhausted Spark pages reconcile disappearances, opt outs, local erasures, source changes and empty scopes', async () => {
  const a = await business('reconcile');
  await connect(a);
  const calls = [];
  realtyNetwork.fetch = async (url, o) => {
    const u = new URL(url); calls.push(u);
    assert.equal(u.origin + u.pathname, base);
    assert.equal(o.redirect, 'error');
    assert.equal(o.headers.Authorization, 'Bearer ' + token);
    assert.doesNotMatch(u.href, /Private|synthetic|Unparsed|Latitude|Longitude|Phone/);
    assert.match(u.searchParams.get('$filter'), /Residential.+02108/);
    return calls.length === 1 ? body([item(1), item(2)], 4, next('L2')) : body([item(3), item(4, { InternetEntireListingDisplayYN: false })], 4);
  };
  const result = await run(a);
  assert.equal(result.count, 3);
  assert.equal(result.excluded, 1);
  assert.equal(calls[1].searchParams.get('$skiptoken'), 'L2');
  assert.equal(calls[0].searchParams.get('$select'), calls[1].searchParams.get('$select'));
  const first = await a.read();
  assert.equal(first.areas[0].closed, 3);
  assert.equal(first.feed.pages, 2);
  assert.doesNotMatch(JSON.stringify(first), /Private Lane|synthetic|ListingKey/);
  assert.equal((await a.post(original)).statusCode, 409);
  assert.equal((await a.post({ ...original, version: first.version, zipCodes: '02109' })).statusCode, 409);
  assert.equal((await a.post({ action: 'remove', key: 'L1', confirm: '1', version: first.version })).statusCode, 200);
  realtyNetwork.fetch = async () => body([item(1), item(2, { MlgCanView: false }), item(5)]);
  const refreshed = await run(a);
  assert.equal(refreshed.count, 1);
  assert.equal(refreshed.removed, 2);
  assert.equal((await a.read()).areas[0].closed, 1);
  realtyNetwork.fetch = async () => body([]);
  assert.equal((await run(a)).removed, 1);
  assert.deepEqual((await a.read()).areas, []);
});

test('incomplete, looping, hostile and rate-limited pages never commit a partial refresh or echo upstream secrets', async () => {
  for (const [i, reply] of [
    () => body([item(2)], 3), () => body([item(2)], 2, 'https://malicious.example/'),
    () => body([item(2)], 2, next('L2')), () => body([item(2)], 2, next('L2') + '&$expand=Media'),
    () => new Response('sensitive ' + token, { status: 429 }), () => new Response(token, { status: 403 }),
    () => body([item(1, { PostalCode: '12345' })]), () => body([item(3)], 9000, next('L3')),
  ].entries()) {
    const a = await business('bad' + i); await connect(a);
    realtyNetwork.fetch = async () => body([item(1)]);
    await run(a);
    const version = (await a.read()).version;
    let calls = 0;
    realtyNetwork.fetch = async () => { calls++; return reply(); };
    const response = await a.post({ ...original, version });
    assert.ok(response.statusCode >= 400);
    assert.ok(calls <= 2);
    assert.ok(!response.body.includes(token));
    assert.equal((await one('SELECT COUNT(*) n FROM ros_realty_observations WHERE workspace_id=? AND project_id=?', [a.workspaceId, a.projectId])).n, 1);
    const hidden = await a.read();
    assert.ok(hidden.feed.blocked);
    assert.deepEqual(hidden.areas, []);
  }
});

test('ACS data.census.gov stock, office share and evidence gates work through the private report and map', async () => {
  const a = await business('stock'); await connect(a);
  realtyNetwork.fetch = async () => body([...Array.from({ length: 15 }, (_, i) => item(i)), item(16, { StandardStatus: 'Active', CloseDate: null, ClosePrice: null })]);
  await run(a);
  const before = await a.read();
  assert.equal(before.areas[0].turnoverPct, null);
  assert.equal(before.areas[0].competition, null);
  const stock = {
    action: 'stock', version: before.version, confirm: '1', boundary: '1', vintage: '2024',
    csv: 'GEO_ID,NAME,B25001_001E,B25001_001M\nGeography,Geographic Area Name,Estimate,Margin of Error\n860Z200US02108,ZCTA5 02108,1000,20'
  };
  for (const bad of [{ boundary: '' }, { csv: stock.csv.replace('1000', '-888888888') }, { csv: stock.csv.replace('02108,ZCTA', '02222,ZCTA') }, { vintage: '2065' }]) {
    assert.equal((await a.post({ ...stock, ...bad })).statusCode, 400);
  }
  const saved = await a.post(stock);
  assert.equal(saved.statusCode, 200, saved.body.slice(0, 150));
  assert.equal((await a.post(stock)).statusCode, 409);
  const version = (await a.read()).version;
  assert.equal((await a.post({ action: 'coverage', month, confirm: '1', version })).statusCode, 200);
  const report = await a.read();
  const area = report.areas[0];
  assert.equal(area.stock, 1000);
  assert.equal(area.stockSource.moe, 20);
  assert.equal(area.turnoverPct, 1.5);
  assert.equal(area.competition.listing.topPct, 20);
  assert.equal(area.competition.listing.offices, 5);
  assert.equal(area.competition.listing.hhi, 2000);
  assert.equal(area.competition.buyer.hhi, 10000);
  assert.equal(area.momentum.recent, 15);
  assert.equal(area.opening.qualified, true);
  const page = await a.browser.get(a.url);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /B25001/);
  assert.match(page.body, /Concentration/);
  assert.doesNotMatch(page.body, /Private Lane|synthetic-spark/);
  const map = await a.browser.get(a.url.replace('/realty', '/territories') + '&vertical=realty');
  assert.equal(map.statusCode, 200);
  assert.match(map.body, /Oak 0/);
  await q("UPDATE ros_realty_sources SET expires_on='2001-01-01' WHERE workspace_id=? AND project_id=?", [a.workspaceId, a.projectId]);
  assert.deepEqual((await a.read()).areas, []);
  assert.equal((await a.post({ action: 'disconnect', confirm: '1', version: report.version })).statusCode, 200);
  for (const table of ['ros_realty_feed', 'ros_realty_stock', 'ros_realty_observations']) {
    assert.equal((await one('SELECT COUNT(*) n FROM ' + table + ' WHERE workspace_id=? AND project_id=?', [a.workspaceId, a.projectId])).n, 0);
  }
});

test('disconnect wins against an in-flight refresh and simultaneous refreshes do not make duplicate requests', async () => {
  const a = await business('race');
  await connect(a);
  realtyNetwork.fetch = async () => body([item(1)]);
  await run(a);
  const version = (await a.read()).version;
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  let requested = 0;
  realtyNetwork.fetch = async () => { requested++; arrived.resolve(); await release.promise; return body([item(2)]); };
  const pending = a.post({ ...original, version });
  await arrived.promise;
  const double = await a.post({ ...original, version });
  assert.equal(double.statusCode, 409);
  assert.equal((await a.read()).feed.busy, true);
  assert.equal((await a.post({ action: 'disconnect', confirm: '1', version })).statusCode, 200);
  release.resolve();
  assert.equal((await pending).statusCode, 409);
  assert.equal(requested, 1);
  assert.equal((await a.read()).hasSource, false);
  assert.equal((await one('SELECT COUNT(*) n FROM ros_realty_observations WHERE workspace_id=? AND project_id=?', [a.workspaceId, a.projectId])).n, 0);
});

test('only an opt-in licensed feed can be purged, expiry is immediate and stale or changed credentials hide counts', async () => {
  const { purgeExpiredSpark } = await import('../src/ros/realty-retention.js');
  const a = await business('expiry'), b = await business('kept');
  await connect(a); await connect(b);
  realtyNetwork.fetch = async () => body([item(1)]);
  await run(a); await run(b);
  assert.equal(await purgeExpiredSpark(a, true), false);
  await q('UPDATE ros_realty_feed SET last_success=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 25 HOUR) WHERE workspace_id=? AND project_id=?', [a.workspaceId, a.projectId]);
  const stale = await a.read();
  assert.equal(stale.feed.blocked, true);
  assert.equal(stale.feed.count, undefined);
  assert.deepEqual(stale.areas, []);
  await run(a);
  await saveProjectConnection(a.workspaceId, a.projectId, 'spark', { token: 'rotated-for-test' });
  assert.equal((await a.read()).connected, false);
  await q("UPDATE ros_realty_sources SET expires_on='2020-01-01' WHERE workspace_id=? AND project_id=?", [a.workspaceId, a.projectId]);
  const expired = await a.read();
  assert.equal(expired.expired, true);
  assert.equal(expired.feed.count, undefined);
  assert.equal(await purgeExpiredSpark(a, false), true);
  assert.equal((await a.read()).hasSource, true);
  assert.equal(await purgeExpiredSpark(a, true), true);
  assert.equal(await purgeExpiredSpark(a, true), false);
  assert.equal((await a.read()).hasSource, false);
  assert.equal((await b.read()).areas[0].closed, 1);
});

test('anonymous scopes request no names, ACS stock can supply a rounded area center, and uploads remain separate', async () => {
  const a = await business('anon');
  await connect(a);
  realtyNetwork.fetch = async (url) => {
    assert.doesNotMatch(decodeURIComponent(url), /OfficeName|FullName/);
    return body([item(1), item(2)]);
  };
  await run(a, { publicNames: '' });
  const before = await a.read();
  assert.doesNotMatch(JSON.stringify(before), /Oak|Blue|West/);
  assert.equal((await a.post({ ...original, version: before.version })).statusCode, 409);
  const preview = await a.post({ ...original, asOf: today, action: 'preview', publicNames: '', csv: 'ListingKey,StandardStatus,ListDate,Area\nL1,Active,2020-01-01,02108' });
  assert.equal(preview.statusCode, 409);
  const r = await a.post({
    action: 'stock', version: before.version, boundary: '1', confirm: '1', vintage: 2024,
    csv: 'ZCTA,B25001_001E,B25001_001M,AreaLatitude,AreaLongitude\n02108,3100,42,42.3611,-71.0625'
  });
  assert.equal(r.statusCode, 200);
  const now = await a.read();
  assert.equal(now.areas[0].lat, 42.36);
  assert.equal(now.areas[0].lon, -71.06);
  const map = await a.browser.get(a.url.replace('/realty', '/territories') + '&vertical=realty');
  assert.doesNotMatch(map.body, /Ana Blue|Oak 1/);
  assert.equal((await a.post({ action: 'clear-stock', confirm: '1', version: now.version })).statusCode, 200);
  assert.equal((await a.read()).areas[0].stock, null);
});

test('page and byte budgets stop non-exhausting providers, including an apparent deletion in a partial page', async () => {
  const a = await business('bounded');
  await connect(a);
  let calls = 0;
  realtyNetwork.fetch = async () => {
    const i = ++calls;
    return body([item(i)], 21, next('L' + i));
  };
  assert.equal((await a.post(original)).statusCode, 409);
  assert.equal(calls, 20);
  assert.equal((await a.read()).hasSource, false);
  realtyNetwork.fetch = async () => body([item(1, { extra: 'x'.repeat(2100000) })]);
  assert.equal((await a.post(original)).statusCode, 409);
  realtyNetwork.fetch = async () => body([item(1)]);
  await run(a);
  realtyNetwork.fetch = async () => body([item(1, { '@removed': { reason: 'deleted' } })], 2);
  const response = await a.post({ ...original, version: (await a.read()).version });
  assert.equal(response.statusCode, 409);
  assert.equal((await a.read()).connected, false);
  assert.equal((await one('SELECT COUNT(*) n FROM ros_realty_observations WHERE workspace_id=? AND project_id=?', [a.workspaceId, a.projectId])).n, 1);
});

test('office shares require 10 attributed sides and 80 percent coverage, and include firms beyond the first five', async () => {
  const { annualInsights } = await import('../src/ros/realty-insights.js');
  const months = Array.from({ length: 12 }, (_, i) => '2024-' + String(i + 1).padStart(2, '0'));
  const credits = Array.from({ length: 10 }, (_, i) => ({ list_office: 'Firm ' + i, saleMonth: '2024-12' }));
  const unknown = { saleMonth: '2024-08' };
  const assess = rows => annualInsights(rows, months, true, true).competition.listing;
  assert.equal(assess(credits.slice(1)).hhi, null);
  assert.equal(assess([...credits, unknown, unknown, unknown]).hhi, null);
  const result = assess([...credits, unknown, unknown]);
  assert.equal(result.hhi, 1000);
  assert.equal(result.topPct, 10);
  assert.equal(result.top3Pct, 30);
  assert.equal(result.leaders.length, 5);
  assert.equal(annualInsights(credits, months, true, false).competition, null);
  assert.equal(annualInsights(credits, months, false, true).momentum, null);
});
