import { grantTestApps } from './helpers.js';
// test/field.live-check-1012.test.js — regressions for the field defects the 2026-10-12 live check confirmed
// (read-only MCP sweep of the live site). Each test fails on d3f85d8 and passes after its fix.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const field = await import('../src/field/store.js');

const realFetch = globalThis.fetch;
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); globalThis.fetch = realFetch; });

async function account(email, scopes = ['read', 'run', 'write', 'publish']) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain: `${email.split('@')[0]}.example`, name: 'CRR', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes, expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await grantTestApps(user.workspace_id, ['field']);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [user.workspace_id]);
  const H = { authorization: `Bearer ${key}` };
  const scope = { workspaceId: user.workspace_id, projectId: project.id, userId: user.id };
  const api = async (tool, body = {}) => {
    const r = await app.inject({ method: 'POST', url: `/api/v1/tools/field/${tool}`, headers: H, payload: { project: project.id, ...body } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const page = async (tool, extra = '') => { const r = await browser.get(`/field/${tool}?format=json&project=${project.id}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { H, user, project, scope, browser, api, page };
}

async function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

// ---- 1. field/map: an API/MCP read without run=true must not make paid Google Geocoding calls ----
test('field/map over the API with run=false makes no paid Google lookup, writes nothing, and lists the lookups in spend.blocked; run=true geocodes', async () => {
  const a = await account('map-spend@example.com');
  await withEnv({ GOOGLE_MAPS_API_KEY: 'test-key', GEOCODE_ENABLED: '0' }, async () => {
    await field.createJobTx(a.scope, { customer_name: 'Pat Pin', address: '1 Test Way, Richmond, KY 40475' });
    await field.createJobTx(a.scope, { customer_name: 'Lee Pin', address: '2 Test Way, Richmond, KY 40475' });
  });
  let calls = 0;
  globalThis.fetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({ status: 'OK', results: [{ geometry: { location: { lat: 37.75, lng: -84.29 }, location_type: 'ROOFTOP' } }] }) }; };
  await withEnv({ GOOGLE_MAPS_API_KEY: 'test-key', GEOCODE_ENABLED: undefined }, async () => {
    const read = await a.api('map', { run: false });
    assert.equal(calls, 0, 'no Google call on a run=false read');
    assert.equal(read.extra.geocoding.attempted, 0);
    assert.equal(read.extra.geocoding.skipped, 'run_false');
    assert.equal(read.source.cost_usd, 0);
    assert.equal(read.spend.run, false);
    assert.notEqual(read.spend.cost_class, 'free', 'a page that can spend is not labelled free');
    assert.deepEqual(read.spend.blocked, [{ endpoint: 'google-geocoding', estimate_usd: 0.01 }]);
    assert.equal((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE geocoded_at IS NOT NULL')).n, 0, 'nothing written');
    const ran = await a.api('map', { run: true });
    assert.equal(calls, 2, 'run=true geocodes');
    assert.equal(ran.extra.geocoding.attempted, 2);
    assert.deepEqual(ran.spend.blocked, []);
  });
});

// ---- 2. field/map: the geocoder is held to one country, and the map-view path keeps the BUG-056 precision gate ----
test('geocoding: Google and Nominatim lookups are restricted to the US; a town-level answer on the map path is stored approximate, never pinned', async () => {
  const org = await import('../src/field/jobs-org.js');
  const a = await account('map-pins@example.com');
  const job = await withEnv({ GOOGLE_MAPS_API_KEY: 'test-key', GEOCODE_ENABLED: '0' }, () => field.createJobTx(a.scope, { customer_name: 'Mo Town', address: 'Monticello' }));
  const urls = [];
  const approx = async (url) => { urls.push(String(url)); return { ok: true, status: 200, json: async () => ({ status: 'OK', results: [{ geometry: { location: { lat: 45.294673, lng: -93.774677 }, location_type: 'APPROXIMATE' } }] }) }; };
  await withEnv({ GOOGLE_MAPS_API_KEY: 'test-key', GEOCODE_ENABLED: undefined, GEOCODE_COUNTRY: undefined }, async () => {
    const data = await org.mapData(a.scope, { fetcher: approx });
    assert.equal(data.geocoding.attempted, 1);
    assert.equal(data.geocoding.found, 0, 'an APPROXIMATE answer is not a found pin');
    assert.equal(data.pins.length, 0);
    const row = await one('SELECT lat, lng, geocode_precision, geocoded_at FROM field_jobs WHERE id=?', [job.id]);
    assert.equal(row.lat, null); assert.equal(row.lng, null);
    assert.equal(row.geocode_precision, 'approximate');
    assert.ok(row.geocoded_at, 'stamped, so the map retries after GEOCODE_RETRY_DAYS');
    const u = new URL(urls[0]);
    assert.equal(u.searchParams.get('components'), 'country:US');
    assert.equal(u.searchParams.get('region'), 'us');
  });
  await withEnv({ GOOGLE_MAPS_API_KEY: undefined, GEOCODE_COUNTRY: undefined }, async () => {
    org.clearGeocodeCache?.();
    const seen = [];
    await org.geocodeAddress('104 Bolton Ave, Richmond', { fetcher: async (url) => { seen.push(String(url)); return { ok: true, status: 200, json: async () => [] }; }, sleep: async () => {} });
    assert.equal(new URL(seen[0]).searchParams.get('countrycodes'), 'us');
  });
});

// ---- 3. field/map by_city: one parser, tail-anchored, case-insensitive; comma-less addresses matched to known cities ----
test('cityOf: state/ZIP tails, unit text and lowercase states no longer make bogus cities; the Map groups comma-less addresses by known city', async () => {
  const cal = await import('../src/field/calendar.js');
  const org = await import('../src/field/jobs-org.js');
  const pages = await import('../src/field/share-pages.js');
  const cases = [
    ['452 Dirksen Hill Road, Beattyville, KY, 41311', 'Beattyville'],
    ['537 Market St., Suite 400 Chattanooga, TN  37402', 'Chattanooga'],
    ['108 Swilcan Bridge Way Georgetown, KY 40324', 'Georgetown'],
    ['2140 Lantern Ridge Drive Richmond, KY 40475', 'Richmond'],
    ['2456 Pierson Dr.  Lexington, KY 40505', 'Lexington'],
    ['750 The Grange Lane, Lexington Ky', 'Lexington'],
    ['1036 pine bloom dr Lexington KY', 'Lexington'],
    ['112 Main St, Richmond KY 40475', 'Richmond'],
    ['112 Main St', ''],
    ['100 Main Street North', ''],
    // review 10/12: a spelled-out state is not the city; a comma-less address with no state/ZIP names no city
    ['123 Main St, Richmond, Kentucky 40475', 'Richmond'],
    ['12 Elm St, Richmond, Kentucky', 'Richmond'],
    ['12 Elm St, Richmond, kentucky', 'Richmond'],
    ['1 A St, Albany, New York 12207', 'Albany'],
    ['1 A St, Washington, DC 20001', 'Washington'],
    ['135 Court Street Plaza', ''],
    ['100 Park Place Commons', ''],
  ];
  for (const [addr, city] of cases) {
    assert.equal(cal.cityOf(addr), city, `calendar: ${addr}`);
    assert.equal(org.cityOf(addr), city, `groups: ${addr}`);
    assert.equal(pages.cityOf(addr), city, `share: ${addr}`);
  }
  const a = await account('map-city@example.com');
  for (const address of ['9 Oak Ln, Lexington, KY 40505', '2721 Old Rosebud Lexington KY', '452 Dirksen Hill Road, Beattyville, KY, 41311', '750 The Grange Lane, Lexington Ky', '']) {
    await withEnv({ GOOGLE_MAPS_API_KEY: undefined, GEOCODE_ENABLED: '0' }, () => field.createJobTx(a.scope, { customer_name: 'City Test', address }));
  }
  const m = await cal.mapJobs(a.scope, {});
  assert.deepEqual(m.by_city.map(g => [g.city, g.count]), [['Lexington', 3], ['(no city)', 1], ['Beattyville', 1]].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])));
});

// ---- 4. field/status: failed background jobs are not "All systems normal", and the failed count is a KPI ----
test('field/status: a job that failed in the last 24 h makes the verdict Degraded and shows in the KPIs; an old failure only in the all-time count', async () => {
  const st = await import('../src/field/status.js');
  assert.equal(st.statusVerdict({ db: true, worker: { healthy: true }, notices: { active: [{ kind: 'incident', title: 'Export delays' }] } }).label, 'Degraded');
  assert.equal(st.statusVerdict({ db: true, worker: { healthy: true }, notices: { active: [{ kind: 'maintenance', title: 'Scheduled upgrade' }] } }).label, 'Under maintenance');
  assert.equal(st.statusVerdict({ db: true, worker: { healthy: true }, queue: { failed: 9, failed_recent: 9 } }).tone, 'warn');
  assert.equal(st.statusVerdict({ db: true, worker: { healthy: true }, queue: { failed: 9, failed_recent: 0 } }).tone, 'good');
  const a = await account('status@example.com');
  await q("INSERT INTO runtime_heartbeats (id, kind, heartbeat_at, scheduler_at) VALUES ('w-test', 'worker', NOW(), NOW())");
  await q("INSERT INTO jobs (type, payload, state, updated_at) VALUES ('x.test', '{}', 'failed', DATE_SUB(NOW(), INTERVAL 3 DAY))");
  let vm = await a.api('status', { run: false });
  const kpi = (label) => vm.kpis.find(k => k.label === label);
  assert.equal(vm.extra.status.queue.failed, 1);
  assert.equal(vm.extra.status.queue.failed_recent, 0);
  assert.equal(kpi('Jobs failed (24 h)').value, 0);
  assert.equal(kpi('Jobs failed (24 h)').sub, '1 failed all time');
  assert.equal(vm.verdict.tone, 'good', 'a failure older than 24 h does not hold the page degraded');
  await q("INSERT INTO jobs (type, payload, state) VALUES ('x.test', '{}', 'failed')");
  vm = await a.api('status', { run: false });
  assert.equal(vm.extra.status.queue.failed_recent, 1);
  assert.equal(kpi('Jobs failed (24 h)').value, 1);
  assert.equal(vm.verdict.label, 'Degraded');
  assert.equal(vm.extra.status.ok, false);
});

// ---- 5. field/calendar: scheduled work orders are the crew dispatch rows, as on /field/dispatch ----
test('field/calendar shows scheduled work orders as Crew dispatch instead of "work orders not installed yet"', async () => {
  const wo = await import('../src/field/work-orders.js');
  const probe = await import('../src/field/schema-probe.js');
  const a = await account('cal-wo@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Wo Test', address: '1 Main St, Richmond, KY' });
  await wo.createWorkOrder(a.scope, { job_id: String(job.id), title: 'Tear-off', scheduled_start: '2026-11-10T08:00', scheduled_end: '2026-11-10T12:00' });
  await wo.createWorkOrder(a.scope, { job_id: String(job.id), title: 'Unscheduled' });
  const cal = await a.page('calendar', '&month=2026-11');
  assert.equal(await probe.hasTable('field_dispatch'), false, 'no migration creates the old peer table');
  assert.equal(cal.extra.dispatch.present, true);
  const k = cal.kpis.find(x => x.label === 'Crew dispatch');
  assert.equal(k.value, 1);
  assert.notEqual(k.sub, 'work orders not installed yet');
  const ev = cal.extra.events.filter(e => e.kind === 'dispatch');
  assert.deepEqual(ev.map(e => [e.date, e.sub]), [['2026-11-10', 'Tear-off']]);
  const disp = await a.page('dispatch', '&date=2026-11-10&view=week');
  assert.equal(disp.extra.dispatch.present, true, 'the two pages agree');
});

// review 10/12: a work-order title on the calendar (page, JSON, ICS) is money-masked for a role without money.view,
// as /field/dispatch masks it.
test('field/calendar masks an amount in a work-order dispatch title for a role without money.view', async () => {
  const wo = await import('../src/field/work-orders.js');
  const team = await import('../src/field/team.js');
  const { loadEvents, buildIcs } = await import('../src/field/calendar.js');
  const { hashPassword } = await import('../src/auth.js');
  const a = await account('cal-mask@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Mask Test', address: '1 Main St, Richmond, KY' });
  await wo.createWorkOrder(a.scope, { job_id: String(job.id), title: 'Tear-off quoted $4,200', scheduled_start: '2026-11-10T08:00', scheduled_end: '2026-11-10T12:00' });
  const own = (await loadEvents(a.scope, { from: '2026-11-01', to: '2026-12-01' })).events.filter(e => e.kind === 'dispatch');
  assert.deepEqual(own.map(e => e.sub), ['Tear-off quoted $4,200'], 'the owner reads the amount');
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.user.workspace_id, 'crew-mask@example.com', hashPassword('longenough123'), 'Crew Mask', 'member']);
  const role = await team.createRole(a.scope, { name: 'Crew no money', permissions: ['jobs.view'] });
  await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
  const crew = { workspaceId: a.user.workspace_id, projectId: a.project.id, userId: r.insertId };
  const { events } = await loadEvents(crew, { from: '2026-11-01', to: '2026-12-01' });
  const ev = events.filter(e => e.kind === 'dispatch');
  assert.equal(ev.length, 1, 'the crew still sees the work order');
  assert.doesNotMatch(JSON.stringify(ev), /4,200|\$4/);
  const ics = buildIcs(events);
  assert.match(ics, /DESCRIPTION:Crew dispatch: Tear-off/, 'the feed carries the work order');
  assert.doesNotMatch(ics, /4\\?,200|\$4/);
});

// ---- 6. Open receivables agree across Receivables, Payments and Home; Job Profit's contract balance is not called A/R ----
test('a job A/R line counts as outstanding on Payments and as unpaid on Home, matching /field/receivables; Profit labels price - received as contract money', async () => {
  const a = await account('ar-agree@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Russ Bank', address: '1 Main St, Richmond, KY', price: '1500' });
  await q('INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, invoice_date, due_date, amount_cents, paid_cents) VALUES (?,?,?,?,?,?,?,0)', [a.user.workspace_id, a.project.id, job.id, 'Books A/R: In Progress', '2026-09-01', '2026-09-15', 150000]);
  const c = await one('SELECT contact_id FROM field_jobs WHERE id=?', [job.id]);
  await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, title, total_cents, paid_cents, public_token, field_job_id) VALUES (?,?, 'invoice', NULL, 'draft', ?, 'Draft', 99900, 0, ?, ?)",
    [a.user.workspace_id, a.project.id, c.contact_id, 'd'.repeat(32), job.id]);
  const ar = await a.page('receivables');
  const pay = await a.page('payments');
  const kpi = (vm, label) => vm.kpis.find(k => k.label === label)?.value;
  assert.equal(kpi(pay, 'Outstanding'), '$1,500.00', 'Payments counts the open A/R line, not the draft');
  assert.equal(kpi(pay, 'Overdue'), '$1,500.00', 'due 2026-09-15, before today');
  assert.match(JSON.stringify(ar.kpis), /1,500\.00/);
  const home = await a.page('home');
  assert.equal(kpi(home, 'Unpaid invoices'), 1);
  assert.equal(home.extra.invoices[0].kind, 'ar');
  assert.equal(home.extra.invoices[0].balance_cents, 150000);
  const profit = await a.page('profit');
  assert.equal(kpi(profit, 'Outstanding A/R'), undefined, 'price - received is not billed A/R');
  assert.ok(kpi(profit, 'Left to collect (contract)'));
});

// ---- 7. field/payables: an undated bill has an unknown age, not "Current" ----
test('open items: a row with no due date and no invoice date ages into "No date", never Current', async () => {
  const items = await import('../src/books/open-items.js');
  assert.equal(items.ageDays('2026-10-12', null, null), null);
  assert.equal(items.bucketOf(items.ageDays('2026-10-12', '', '')), 'undated');
  assert.equal(items.bucketOf(items.ageDays('2026-10-12', null, '2026-10-12')), 'current', 'dated today is still current');
  const aging = items.agingOf([{ balance_cents: 841876, bucket: items.bucketOf(items.ageDays('2026-10-12', null, null)) }]);
  assert.equal(aging.current, 0);
  assert.equal(aging.undated, 841876);
  assert.ok(items.BUCKETS.some(b => b.key === 'undated' && b.label === 'No date'));
});

// ---- 8. A/P paste: a month-header row is not a company expense ----
test('A/P import rejects a text-only row (a month header) instead of storing a $null company expense and a vendor; a dated check with no amount is kept and flagged', async () => {
  const { applySheetImport } = await import('../src/field/import.js');
  const a = await account('ap-headers@example.com');
  const csv = 'Invoice or Check #,Job ID,Supplier,Invoice Date,Amount Owed\nFebruary,,February,,\nCheck 2801,,Jose Valle JR,2/6/2026,\nCHK-1,,Office Depot,2/7/2026,19.99\n';
  const r = await applySheetImport(a.scope, { tab: 'ap', csv });
  assert.deepEqual(r.counts, { create: 0, skip: 0, rejected: 1, company_expense: 2 });
  assert.match(r.rows.find(x => x.row === 2).error, /Blank row/);
  assert.match(r.rows.find(x => x.row === 3).note, /no amount in the sheet/);
  const ex = await q('SELECT supplier FROM field_company_expenses WHERE project_id=? ORDER BY id', [a.project.id]);
  assert.deepEqual(ex.map(e => e.supplier), ['Jose Valle JR', 'Office Depot']);
  assert.equal((await one("SELECT COUNT(*) AS n FROM books_vendors WHERE project_id=? AND name='February'", [a.project.id])).n, 0, 'no vendor named after a month');
});

// ---- 9. Admin over an API key: every page agrees (a key never holds admin), and team admin writes are refused ----
test('an owner API key is not admin on field/team either, and cannot run team admin writes; the owner browser session still can', async () => {
  const a = await account('key-admin@example.com');
  const teamVm = await a.api('team', { run: false });
  assert.equal(teamVm.extra.can_admin, false, 'field/team agrees with settings/payments/calendar over a key');
  const settings = await a.api('settings', { run: false });
  assert.equal(settings.extra.is_admin, false);
  const r = await app.inject({ method: 'POST', url: '/api/v1/tools/field/team', headers: a.H, payload: { project: a.project.id, run: true, action: 'create-role', params: { name: 'Key Role', permissions: 'jobs.view' } } });
  const body = r.json();
  assert.ok(r.statusCode === 403 || body.statusCode === 403 || /owner or a role with the admin permission/.test(JSON.stringify(body)), `refused: ${r.statusCode} ${JSON.stringify(body).slice(0, 300)}`);
  assert.equal((await one("SELECT COUNT(*) AS n FROM field_roles WHERE name='Key Role'")).n, 0, 'no role was created over the key');
  const page = await a.page('team');
  assert.equal(page.extra.can_admin, true, 'the owner in the browser is still admin');
});

// ---- 10. field/photo-ai: a job-thread note carries its real time, not 0 (epoch), newest first ----
test('translatableThread gives notes their field_log time and lists items newest first', async () => {
  const jobThread = await import('../src/field/job-thread.js');
  const a = await account('thread-at@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Thread Test', address: '1 Main St, Richmond, KY' });
  const reader = { all: q, get: one, run: q };
  await field.writeLog(reader, a.scope, job.id, 'note', 'Roofing Books: added to the Master List (row 110)', { source: 'app' });
  await q("UPDATE field_log SET created_at='2026-10-01 14:00:00' WHERE job_id=? AND said LIKE 'Roofing Books%'", [job.id]);
  await field.writeLog(reader, a.scope, job.id, 'note', 'Newer note', { source: 'app' });
  await q("UPDATE field_log SET created_at='2026-10-05 09:30:00' WHERE job_id=? AND said='Newer note'", [job.id]);
  const items = (await jobThread.translatableThread(a.scope, job.id, { moneyView: true })).filter(i => i.type === 'note');
  assert.equal(items.length, 2);
  for (const i of items) assert.ok(i.at > Date.parse('2026-01-01T00:00:00Z'), `note ${i.id} has a real time, not ${i.at}`);
  assert.deepEqual(items.map(i => i.text), ['Newer note', 'Roofing Books: added to the Master List (row 110)'], 'newest first');
});

// ---- 11. MCP row limits also cap the record lists in extra ----
test('shapeResult: the default and explicit row limits trim record lists in extra (including nested lists); plain-value lists stay untouched', async () => {
  const { shapeResult } = await import('../src/api/mcp-tools.js');
  const recs = n => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `row ${i + 1}` }));
  const body = { tables: [{ columns: [], rows: recs(32) }], extra: { rows: recs(32), statuses: ['a', 'b', 'c', 'd', 'e'], board: { cards: recs(120), count: 120 }, perms: { admin: false } } };
  const out = JSON.parse(shapeResult({ status: 200, body }, { max_rows: 3 }).content[0].text);
  assert.equal(out.tables[0].rows.length, 3);
  assert.equal(out.extra.rows.length, 3);
  assert.equal(out.extra.board.cards.length, 3);
  assert.equal(out.extra.board.count, 120);
  assert.deepEqual(out.extra.statuses, ['a', 'b', 'c', 'd', 'e'], 'a list of plain values is not records');
  assert.deepEqual(out.extra_trimmed, { rows: 32, 'board.cards': 120 });
  assert.deepEqual(out.extra.perms, { admin: false });
  const whole = JSON.parse(shapeResult({ status: 200, body }, {}).content[0].text);
  assert.equal(whole.extra.rows.length, 25, 'the default max_rows also applies to extra');
  assert.equal(whole.extra.board.cards.length, 25);
  assert.deepEqual(whole.extra.statuses, body.extra.statuses, 'plain values remain untrimmed');
  assert.deepEqual(whole.extra_trimmed, { rows: 32, 'board.cards': 120 });
});
