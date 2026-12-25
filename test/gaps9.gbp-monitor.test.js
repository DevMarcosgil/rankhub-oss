import { browserRequest } from './helpers.js';
// Lane 9 gap 6: GBP edit monitor. Normalized snapshots on every my_business_info fetch, field-by-field diff,
// "we changed this" attribution, weekly opt-in priced job. Paid calls faked.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { signup, fakeDfs, ctx } from './gaps9.fixture.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { tick } = await import('../src/jobs.js');
const { getTool } = await import('../src/tools/registry.js');
const { normalizeProfile, diffSnapshots, attributeChange } = await import('../src/engines/gbp-monitor.js');
const { gbpMonitorDeps } = await import('../src/jobs/gbp_monitor.js');
const { GBP_MONITOR_PRICE } = await import('../src/tools/local.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const P1 = {
  type: 'google_business_info', title: 'Acme Roofing', category: 'Roofing contractor', additional_categories: ['Gutter cleaning service'],
  description: 'Roof repair in Richmond.', address: '123 Main St, Richmond, KY 40475', phone: '+1 859-555-0100', url: 'https://acmeroofing.example', cid: '123',
  latitude: 37.7479, longitude: -84.2947, attributes: { available_attributes: { service_options: ['onsite_services', 'online_estimates'] } },
  rating: { value: 4.7, votes_count: 40 }, work_hours: { timetable: { monday: [{ open: { hour: 8, minute: 0 }, close: { hour: 17, minute: 0 } }], sunday: [] } },
};
// Google hid the address, removed an attribute; the phone changed; one more review arrived.
const P2 = { ...P1, address: null, phone: '+1 859-555-0199', attributes: { available_attributes: { service_options: ['onsite_services'] } }, rating: { value: 4.7, votes_count: 41 } };

test('normalize + diff: NAP fields are flagged, attributes diff as sets, rating/count are metrics, unchanged fields are silent', () => {
  const a = normalizeProfile(P1); const b = normalizeProfile(P2);
  assert.equal(a.address_visibility, 'shown');
  assert.equal(b.address_visibility, 'hidden');
  assert.equal(a.hours, 'mon 08:00-17:00; sun closed');
  assert.deepEqual(a.attributes, ['service_options: online_estimates', 'service_options: onsite_services']);
  assert.equal(a.service_area, null, 'no service-area field in the response -> null, never guessed');
  const d = diffSnapshots(a, b);
  const by = Object.fromEntries(d.map((x) => [x.field, x]));
  assert.deepEqual(Object.keys(by).sort(), ['address', 'address_visibility', 'attributes', 'phone', 'review_count']);
  assert.equal(by.address_visibility.severity, 'nap');
  assert.equal(by.address_visibility.old, 'shown');
  assert.equal(by.address_visibility.new, 'hidden');
  assert.equal(by.phone.severity, 'nap');
  assert.equal(by.attributes.severity, 'edit');
  assert.equal(by.attributes.detail, 'removed: service_options: online_estimates');
  assert.equal(by.review_count.severity, 'metric');
  assert.equal(by.review_count.detail, '+1');
  assert.deepEqual(diffSnapshots(a, normalizeProfile({ ...P1, title: ' Acme Roofing ' })), [], 'case and spacing are ignored');
});

test('attribution: only a logged edit of the same field in the window reads "us"', () => {
  const change = { field: 'phone', new_value: '+1 859-555-0199', severity: 'nap', detected_at: '2026-10-08T12:00:00Z' };
  const prevAt = '2026-10-01T12:00:00Z';
  assert.match(attributeChange(change, [], prevAt).who, /Google or a user suggestion/);
  assert.equal(attributeChange(change, [{ id: 1, field: 'phone', new_value: '+1 859-555-0199', changed_at: '2026-10-05T00:00:00Z' }], prevAt).ours, true);
  assert.equal(attributeChange(change, [{ id: 1, field: 'phone', new_value: '+1 000-000-0000', changed_at: '2026-10-05T00:00:00Z' }], prevAt).ours, false, 'logged value must match');
  assert.equal(attributeChange(change, [{ id: 1, field: 'phone', new_value: null, changed_at: '2026-09-01T00:00:00Z' }], prevAt).ours, false, 'edit long before the previous snapshot does not count');
  assert.equal(attributeChange(change, [{ id: 1, field: 'website', changed_at: '2026-10-05T00:00:00Z' }], prevAt).ours, false);
  assert.match(attributeChange({ ...change, field: 'review_count', severity: 'metric' }, [], prevAt).who, /review activity/);
});

test('every Fetch stores a snapshot; the second builds the change log; the monitor tab shows NAP in red; owner edits read "us"', async () => {
  const s = await signup(app);
  let profile = P1;
  const dfs = fakeDfs(() => ({ result: [{ items: [profile] }], cost: 0.003 }));
  await getTool('local/gbp-optimization').handler(ctx(s, { run: true }, { action: 'refresh', business: 'Acme Roofing' }, dfs));
  assert.equal((await one('SELECT COUNT(*) AS n FROM gbp_monitor_snapshots')).n, 1);
  assert.equal((await one('SELECT COUNT(*) AS n FROM gbp_changes')).n, 0, 'first snapshot has nothing to compare');
  // rubric tab carries the Edit monitor tab
  const rub = await getTool('local/gbp-optimization').handler(ctx(s));
  assert.ok(rub.tabs.some((t) => t.key === 'edit-monitor'));

  profile = P2;
  await getTool('local/gbp-optimization').handler(ctx(s, { run: true }, { action: 'refresh', business: 'Acme Roofing' }, dfs));
  assert.equal(dfs.calls.length, 2);
  const changes = await q('SELECT field, severity, old_value, new_value FROM gbp_changes ORDER BY id');
  assert.equal(changes.length, 5);
  assert.ok(changes.some((c) => c.field === 'phone' && c.old_value === '+1 859-555-0100' && c.new_value === '+1 859-555-0199'));

  // log our own phone edit through the route, then the change reads "us"
  const r = await browserRequest(app, { method: 'POST', url: '/x/gbp-monitor/own-change', headers: { cookie: s.cookie }, payload: { project: String(s.project.id), field: 'phone', new_value: '+1 859 555 0199', changed_at: new Date().toISOString().slice(0, 10) } });
  assert.equal(r.statusCode, 302);
  const vm = (await app.inject({ method: 'GET', url: `/local/gbp-optimization?project=${s.project.id}&tab=edit-monitor&format=json`, headers: { cookie: s.cookie } })).json();
  assert.equal(vm.state, 'ok');
  assert.equal(vm.kpis[0].value, 2);
  assert.equal(vm.kpis[2].value, 3, 'address, address visibility, phone');
  const log = vm.tables[0].rows;
  assert.equal(log.find((x) => x.field === 'Phone').who, 'us (logged edit)');
  assert.match(log.find((x) => x.field === 'Address shown / hidden').who, /Google or a user suggestion/);
  assert.match(log.find((x) => x.field === 'Review count').who, /review activity/);
  assert.equal(vm.tables[1].rows.length, 1, 'our logged edit is listed');

  // mark one reviewed
  const addr = await one('SELECT id FROM gbp_changes WHERE field = "address_visibility"');
  await browserRequest(app, { method: 'POST', url: `/x/gbp-monitor/changes/${addr.id}/reviewed`, headers: { cookie: s.cookie }, payload: { project: String(s.project.id) } });
  assert.equal((await one('SELECT reviewed FROM gbp_changes WHERE id = ?', [addr.id])).reviewed, 1);

  const html = await app.inject({ method: 'GET', url: `/local/gbp-optimization?project=${s.project.id}&tab=edit-monitor`, headers: { cookie: s.cookie } });
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Name, address or phone changed/);
  assert.match(html.body, /We changed this/);
  assert.match(html.body, /Turn on weekly check/);
  const rubHtml = await app.inject({ method: 'GET', url: `/local/gbp-optimization?project=${s.project.id}`, headers: { cookie: s.cookie } });
  assert.equal(rubHtml.statusCode, 200);
  assert.match(rubHtml.body, /Edit monitor/);
});

test('weekly check: owner opt-in after the price tick; the job fetches, stores, diffs and queues the next week; pause stops spending', async () => {
  const s = await signup(app);
  const post = (url, payload) => browserRequest(app, { method: 'POST', url, headers: { cookie: s.cookie }, payload: { project: String(s.project.id), ...payload } });
  await post('/x/gbp-monitor/schedule', { confirm: '1' });
  assert.equal((await one('SELECT COUNT(*) AS n FROM gbp_monitor_schedules')).n, 0, 'needs a fetched profile first');
  await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [s.project.id, JSON.stringify({ profile: P1 })]);
  await q('INSERT INTO gbp_monitor_snapshots (project_id, source, data) VALUES (?, "page", ?)', [s.project.id, JSON.stringify(normalizeProfile(P1))]);
  await post('/x/gbp-monitor/schedule', {});
  assert.equal((await one('SELECT COUNT(*) AS n FROM gbp_monitor_schedules')).n, 0, 'no schedule without the price confirmation');
  await q('UPDATE users SET role = "member"');
  await post('/x/gbp-monitor/schedule', { confirm: '1' });
  assert.equal((await one('SELECT COUNT(*) AS n FROM gbp_monitor_schedules')).n, 0, 'members cannot opt in');
  await q('UPDATE users SET role = "owner"');
  await post('/x/gbp-monitor/schedule', { confirm: '1', start: 'now' });
  const sched = await one('SELECT * FROM gbp_monitor_schedules');
  assert.equal(sched.business, 'Acme Roofing');
  assert.equal(sched.cid, '123');
  assert.equal(Number(sched.est_cost), GBP_MONITOR_PRICE());

  const fake = fakeDfs(() => ({ result: [{ items: [P2] }], cost: 0.003 }));
  gbpMonitorDeps.client = () => fake;
  const t = await tick({ budgetMs: 15000 });
  assert.equal(t.done, 1);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].endpoint, 'business_data/google/my_business_info/live');
  assert.equal(fake.calls[0].task.keyword, 'cid:123');
  assert.equal((await one('SELECT COUNT(*) AS n FROM gbp_monitor_snapshots WHERE source = "weekly"')).n, 1);
  assert.equal((await one('SELECT COUNT(*) AS n FROM gbp_changes')).n, 5);
  const next = await one('SELECT * FROM jobs WHERE type = "gbp_monitor" AND state = "queued"');
  assert.ok(next && new Date(next.run_after) > new Date(Date.now() + 6 * 86400000), 'next week queued');

  await post('/x/gbp-monitor/schedule/pause', {});
  await q('UPDATE jobs SET run_after = NOW() WHERE id = ?', [next.id]);
  await tick({ budgetMs: 15000 });
  assert.equal(fake.calls.length, 1, 'paused check does not spend');
  const vm = (await app.inject({ method: 'GET', url: `/local/gbp-optimization?project=${s.project.id}&tab=edit-monitor&format=json`, headers: { cookie: s.cookie } })).json();
  assert.equal(vm.kpis[3].value, 'paused');
});
