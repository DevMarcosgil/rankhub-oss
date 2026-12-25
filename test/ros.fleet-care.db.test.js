import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';
process.env.ROS_FULL_SUITE = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { readStrategyResources, changeStrategyResources } = await import('../src/ros/strategy-resources.js');

let app, browser, owner, n = 0;
before(async () => {
  assert.ok(ok);
  await resetTables();
  app = await buildApp({ logger: false });
  owner = await createWorkspaceWithOwner({ name: 'Ana', email: 'fleet@example.com', password: 'owner-secret-123', workspaceName: 'Workshop' });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
});
after(async () => { await app?.close(); await closePool(); });
async function project() {
  const row = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [owner.workspaceId, 'Project ' + (++n), 'project' + n + '.example.com']);
  return { workspaceId: owner.workspaceId, userId: owner.userId, role: 'owner', projectId: row.insertId };
}
const params = s => [s.workspaceId, s.projectId];
const { readFleet, readFleetReadiness, changeFleet } = await import('../src/ros/fleet-care.js');
const vehicle = { action: 'vehicle', name: 'Truck <A>', number: 'U2', revision: 0, miles: 28000, hours: '340.6' };
const change = (s, key, revision, action, input = {}) => changeFleet(s, { action, key, revision, ...input });
const page = s => '/ros/grow/fleet?project=' + s.projectId;

test('owner can add a real truck through CSRF-protected forms with a stock location, revision and project checks', async () => {
  const s = await project();
  const res = await browser.get(page(s));
  assert.equal(res.statusCode, 200, res.body.slice(0, 250));
  assert.match(res.body, /Fleet readiness/);
  assert.equal((await app.inject({ url: page(s), method: 'POST', payload: vehicle, headers: { cookie: browser.cookie() } })).statusCode, 403);
  const save = await browser.post(page(s), vehicle);
  assert.equal(save.statusCode, 303, save.body.slice(0, 250));
  const list = await browser.get(page(s) + '&format=json');
  assert.match(list.headers['cache-control'], /no-store/);
  const { items: [item] } = list.json().view;
  assert.equal(item.miles, 28000);
  assert.equal(item.hours, 340.6);
  const html = await browser.get(save.headers.location);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Truck &lt;A&gt;/);
  assert.equal((await browser.post(page(s), vehicle)).statusCode, 409);
  const location = await one('SELECT l.kind FROM field_stock_locations l INNER JOIN field_vehicles v ON l.workspace_id=v.workspace_id AND l.project_id=v.project_id AND l.id=v.location_id WHERE v.workspace_id=? AND v.project_id=?', params(s));
  assert.equal(location.kind, 'vehicle');
  assert.equal((await readStrategyResources(s)).equipment[0].key, item.key);
  const other = await project();
  await assert.rejects(change(other, item.key, 0, 'stop', { note: 'Bad' }), { statusCode: 404 });
  assert.equal((await browser.post(page(s), { ...vehicle, project: other.projectId })).statusCode, 404);
  await assert.rejects(readFleetReadiness({ ...s, workspaceId: s.workspaceId + 9999 }), { statusCode: 404 });
  await q("UPDATE users SET role='admin' WHERE id=? AND workspace_id=?", [s.userId, s.workspaceId]);
  try {
    assert.equal((await browser.get(page(s))).statusCode, 403);
    assert.equal((await browser.post(page(s), vehicle)).statusCode, 403);
    await assert.rejects(readFleetReadiness(s), { statusCode: 403 });
  } finally { await q("UPDATE users SET role='owner' WHERE id=? AND workspace_id=?", [s.userId, s.workspaceId]); }
});

test('earliest of calendar, engine hours and odometer triggers service, completion advances all and preserves cost evidence', async () => {
  const s = await project();
  const { key } = await changeFleet(s, vehicle);
  await change(s, key, 1, 'plan', { title: 'Oil', days: 90, everyMiles: 3000, everyHours: 50 });
  let board = await readFleet(s, key);
  const plan = board.selected.plans[0];
  assert.equal(plan.dueMiles, 31000);
  assert.equal(plan.dueHours, 390.6);
  assert.equal(board.selected.status, 'ready');
  await change(s, key, 2, 'meter', { hours: '385.6', miles: 28500 });
  assert.equal((await readFleetReadiness(s))[key].status, 'due');
  await change(s, key, 3, 'meter', { hours: '391.7', miles: 29001 });
  assert.equal((await readFleetReadiness(s))[key].status, 'overdue');
  const done = { planId: plan.id, miles: 29001, hours: '391.7', cost: '71.23', note: 'Invoice 45', vendor: 'Service' };
  const race = await Promise.allSettled([change(s, key, 4, 'service', done), change(s, key, 4, 'service', done)]);
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  board = await readFleet(s, key);
  assert.equal(board.selected.status, 'ready');
  assert.equal(board.selected.plans[0].dueMiles, 32001);
  assert.equal(board.selected.plans[0].dueHours, 441.7);
  assert.equal(board.history[0].costCents, 7123);
  assert.equal(board.history[0].note, 'Invoice 45');
  assert.equal(board.history[0].hours, 391.7);
  assert.equal(board.history[0].vendor, 'Service');
  assert.equal((await one('SELECT odometer FROM field_vehicles WHERE workspace_id=? AND project_id=?', params(s))).odometer, 29001);
  assert.doesNotMatch(JSON.stringify(await readFleetReadiness(s)), /Invoice 45|7123/);
  for (const data of [{ miles: 22 }, { hours: '300.00' }, { miles: '5e6' }, { hours: 405, on: '2000-01-01' }, { hours: 405, on: '2100-01-01' }]) {
    await assert.rejects(change(s, key, 5, 'meter', data), { statusCode: 400 });
  }
  await assert.rejects(change(s, key, 5, 'service', { ...done, cost: '0.005' }), { statusCode: 400 });
  await assert.rejects(change(s, key, 5, 'plan', { title: 'Broken', dueOn: '2025-02-29' }), { statusCode: 400 });
  await change(s, key, 5, 'retire', { planId: plan.id, note: 'Replaced' });
  assert.equal((await readFleet(s, key)).selected.plans.length, 0);
});

test('out of service warns on active holds and blocks new allocations, expiry and scoped release stay distinct', async () => {
  const s = await project();
  const { key } = await changeFleet(s, vehicle);
  const reserve = { action: 'reserve', territory: 'A', key };
  await changeStrategyResources(s, { ...reserve, revision: 0 });
  await change(s, key, 1, 'stop', { note: 'Brake inspection' });
  const item = (await readFleetReadiness(s))[key];
  assert.equal(item.blocked, 'Out of service');
  assert.match(item.alerts.join(' '), /hold/i);
  assert.doesNotMatch(JSON.stringify(item), /Brake inspection/);
  const board = await readStrategyResources(s);
  await changeStrategyResources(s, { action: 'release', id: board.allocations[0].id, revision: board.revision });
  await assert.rejects(changeStrategyResources(s, { ...reserve, revision: board.revision + 1 }), { statusCode: 409 });
  await change(s, key, 2, 'documents', { insurance: '2000-01-02', registration: '2001-01-01' });
  await change(s, key, 3, 'resume', { note: 'Inspected' });
  const after = (await readFleetReadiness(s))[key];
  assert.match(after.alerts.join(' '), /Insurance expired/);
  assert.match(after.alerts.join(' '), /Registration expired/);
  assert.equal((await readStrategyResources(s)).equipment[0].available, '0');
  await change(s, key, 4, 'documents', { insurance: '2100-01-01', registration: '2100-01-01' });
  assert.equal((await readStrategyResources(s)).equipment[0].available, '1');
});

test('facility assets support one-time checks, service history and project-scoped plans', async () => {
  const s = await project();
  const { key } = await changeFleet(s, { action: 'asset', name: 'Lift', category: 'Equipment', revision: 0 });
  await change(s, key, 1, 'plan', { title: 'Inspect', dueOn: '2000-01-02' });
  const item = (await readFleet(s, key)).selected;
  assert.equal(item.status, 'overdue');
  const other = await project();
  const truck = await changeFleet(other, vehicle);
  const done = { planId: item.plans[0].id, note: 'Checked' };
  await assert.rejects(change(other, truck.key, 1, 'service', done), { statusCode: 404 });
  await change(s, key, 2, 'service', done);
  assert.equal((await readFleet(s, key)).selected.plans.length, 0);
  assert.equal((await one('SELECT COUNT(*) AS n FROM field_asset_service_records WHERE workspace_id=? AND project_id=? AND asset_id=?', [...params(s), key.split(':')[1]])).n, 1);
  await change(s, key, 3, 'stop', { note: 'Inspect again' });
  assert.equal((await readFleetReadiness(s))[key].blocked, 'Out of service');
  assert.equal((await readStrategyResources(s)).equipment.find(x=>x.key===key).available,'0');
  await assert.rejects(changeStrategyResources(s,{action:'reserve',key,territory:'Berea',revision:0}),{statusCode:409});
  const report=await browser.get('/ros/grow/strategy?project='+s.projectId);
  assert.match(report.body,/1 unavailable/);
  assert.ok(report.body.includes('1 without a service plan'));
  assert.doesNotMatch(report.body,/Inspect again/);
  await assert.rejects(change(s, key, 4, 'resume', { note: '' }), { statusCode: 400 });
  await change(s, key, 4, 'resume', { note: 'Checked' });
  assert.equal((await readFleetReadiness(s))[key].blocked, '');
  assert.equal((await readStrategyResources(s)).equipment.find(x=>x.key===key).available,'1');
});

test('calendar includes only current deadlines and neutralizes control characters, real service forms render and close', async () => {
  const s = await project();
  const { key } = await changeFleet(s, { ...vehicle, insurance: '2000-01-01', registration: '2100-01-01' });
  const title = 'Inspection — Équipement '.repeat(3) + '\r\nATTENDEE:malicious';
  const save = await browser.post(page(s), { action: 'plan', key, revision: '1', title, dueOn: '2099-11-22' });
  assert.equal(save.statusCode, 303, save.body.slice(0, 250));
  const html = await browser.get(save.headers.location);
  assert.equal(html.statusCode, 200, html.body.slice(0, 250));
  assert.match(html.body, /Complete service/);
  assert.match(html.body, /fleet.*format=ics/);
  const plan = (await readFleet(s, key)).selected.plans[0];
  const cal = await browser.get(page(s) + '&format=ics');
  assert.equal(cal.statusCode, 200);
  assert.match(cal.headers['content-type'], /text\/calendar/);
  assert.match(cal.headers['cache-control'], /no-store/);
  assert.equal((cal.body.match(/BEGIN:VEVENT/g) || []).length, 2);
  assert.match(cal.body, /DTSTART;VALUE=DATE:20991122/);
  assert.match(cal.body, /TRIGGER:-P7D/);
  assert.doesNotMatch(cal.body, /20000101|\r\nATTENDEE/);
  for (const line of cal.body.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75);
  const done = await browser.post(page(s), { action: 'service', revision: '2', key, planId: plan.id, note: 'PRIVATE NOTES' });
  assert.equal(done.statusCode, 303);
  const refreshed = await browser.get(page(s) + '&format=ics');
  assert.doesNotMatch(refreshed.body, /20991122|PRIVATE NOTES/);
  const docs = await browser.post(page(s), { action: 'documents', key, revision: '3', insurance: '', registration: '2101-01-01' });
  assert.equal(docs.statusCode, 303);
  assert.equal((await readFleet(s, key)).selected.insurance, '2000-01-01');
});

test('Books equipment honors money and app access, hides restricted costs and never posts a ledger change', async () => {
  const s = await project();
  const { insertId: id } = await q(`INSERT INTO books_fixed_assets
 (workspace_id,project_id,name,serial_no,acquired_on,placed_in_service_on,cost_cents,useful_life_months,
 asset_account_id,accumulated_account_id,expense_account_id,acquisition_account_id)
 VALUES (?,?,'Heavy equipment','PRIVATE SERIAL',CURRENT_DATE,CURRENT_DATE,99999999,120,1,2,3,4)`, params(s));
  const key = 'capital:' + id;
  await change(s, key, 0, 'meter', { hours: 400 });
  await change(s, key, 1, 'repair', { note: 'Replace belt', cost: '250.07' });
  const record = await readFleet(s, key);
  assert.equal(record.history[0].costCents, 25007);
  assert.doesNotMatch(JSON.stringify(record), /99999999|PRIVATE SERIAL/);
  const limited = { ...s, canMoney: false };
  assert.deepEqual(await readFleetReadiness(limited), {});
  await assert.rejects(readFleet(limited, key), { statusCode: 404 });
  const { key: truck } = await changeFleet(s, { ...vehicle, revision: 2 });
  await change(s, truck, 3, 'repair', { note: 'Fluids', cost: '36.50' });
  assert.equal((await readFleet(limited, truck)).history[0].costCents, null);
  await assert.rejects(change(limited, truck, 4, 'repair', { note: 'Fluids', cost: '32' }), { statusCode: 403 });
  await setWorkspaceApps(s.workspaceId, ['books'], { status: 'canceled' });
  try {
    const filtered = await readFleet(s);
    assert.doesNotMatch(JSON.stringify(filtered), /Replace belt|Heavy equipment/);
    await assert.rejects(change(s, key, 4, 'stop', { note: 'Stop' }), { statusCode: 404 });
    await setWorkspaceApps(s.workspaceId, ['field'], { status: 'canceled' });
    await assert.rejects(readFleet(s), { statusCode: 403 });
    await assert.rejects(change(s, truck, 4, 'stop', { note: 'Stop' }), { statusCode: 403 });
  } finally { await setWorkspaceApps(s.workspaceId, APP_KEYS); }
  const row = await one('SELECT cost_cents,acquisition_journal_id FROM books_fixed_assets WHERE workspace_id=? AND project_id=? AND id=?', [...params(s), id]);
  assert.equal(Number(row.cost_cents), 99999999);
  assert.equal(Number(row.acquisition_journal_id), 0);
});

test('failed registration and invalid schedules roll back fully, custom first targets give way to repeat intervals', async () => {
  const s = await project();
  await assert.rejects(changeFleet(s, { ...vehicle, miles: '5.9' }), { statusCode: 400 });
  assert.equal((await one('SELECT COUNT(*) AS n FROM field_stock_locations WHERE workspace_id=? AND project_id=?', params(s))).n, 0);
  const { key } = await changeFleet(s, { ...vehicle, hours: null });
  await assert.rejects(change(s, key, 1, 'plan', { title: 'Check', everyHours: 10 }), { statusCode: 400 });
  await assert.rejects(change(s, key, 1, 'plan', { title: 'Check', days: '0' }), { statusCode: 400 });
  await change(s, key, 1, 'plan', { title: 'Check', everyMiles: 5000, firstMiles: 28001 });
  let view = await readFleet(s, key);
  assert.equal(view.selected.status, 'due');
  assert.equal(view.selected.plans[0].dueMiles, 28001);
  const completion = { planId: view.selected.plans[0].id, note: 'Checked' };
  await assert.rejects(change(s, key, 2, 'service', completion), { statusCode: 400 });
  await change(s, key, 2, 'service', { ...completion, miles: 28003 });
  view = await readFleet(s, key);
  assert.equal(view.selected.plans[0].dueMiles, 33003);
  assert.equal(view.selected.status, 'ready');
  assert.equal((await browser.get(page(s) + '&key=asset:9999999')).statusCode, 404);
  const stale = await browser.post(page(s) + '&key=' + key, { ...completion, key, action: 'service', revision: '2' }, { accept: 'text/html' });
  assert.equal(stale.statusCode, 409);
  assert.match(stale.body, /Fleet records changed/);
});

test('service history export isolates the selected unit, protects formulas and totals documented costs only', async () => {
  const s = await project();
  const { key } = await changeFleet(s, vehicle);
  await change(s, key, 1, 'repair', { note: '=1+1', vendor: '@vendor', cost: '24.08' });
  await change(s, key, 2, 'repair', { note: 'Unpriced repair' });
  await changeFleet(s, { action: 'asset', name: 'Secret machine', revision: 3 });
  const view = await readFleet(s, key);
  assert.equal(view.yearToDate.knownCents, 2408);
  assert.equal(view.yearToDate.missingCosts, 1);
  const csv = await browser.get(page(s) + '&key=' + key + '&format=csv&year=' + view.today.slice(0, 4));
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.headers['cache-control'], /no-store/);
  assert.match(csv.body, /'=1\+1/);
  assert.match(csv.body, /'@vendor/);
  assert.match(csv.body, /2408/);
  assert.doesNotMatch(csv.body, /Secret machine/);
  const other = await project();
  assert.equal((await browser.get(page(other) + '&key=' + key + '&format=csv')).statusCode, 404);
  assert.equal((await browser.get(page(s) + '&key=' + key + '&format=csv&year=19e3')).statusCode, 400);
  const noCosts = await readFleet({ ...s, canMoney: false }, key);
  assert.equal(noCosts.yearToDate, null);
});

test('a mistyped reading can be reversed once with a reason and a preserved audit trail', async () => {
  const s = await project();
  const { key } = await changeFleet(s, vehicle);
  await change(s, key, 1, 'meter', { miles: 280000, hours: 341 });
  const undo = { note: 'Extra zero' };
  await assert.rejects(change(s, key, 2, 'undoMeter', {}), { statusCode: 400 });
  await change(s, key, 2, 'undoMeter', undo);
  const view = await readFleet(s, key);
  assert.equal(view.selected.miles, 28000);
  assert.equal(view.selected.hours, 340.6);
  assert.equal(view.history[0].note, 'Extra zero');
  assert.equal(view.history[1].miles, 280000);
  await assert.rejects(change(s, key, 3, 'undoMeter', undo), { statusCode: 409 });
  await change(s, key, 3, 'meter', { miles: 28005 });
  await change(s, key, 4, 'plan', { title: 'Oil', everyMiles: 1000 });
  await assert.rejects(change(s, key, 5, 'undoMeter', undo), { statusCode: 409 });
});
