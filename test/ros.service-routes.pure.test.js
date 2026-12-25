import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerRosAllRoutes } from '../src/ros/index.js';

const actions = [
  ['jobs/7/change-orders', { description: 'Replace flashing', amount_cents: 2300 }, 'createChangeOrder'],
  ['recurring/plans', { customer_id: 3, title: 'Inspect roof', next_due_date: '2028-02-29' }, 'createRecurringPlan'],
  ['customers/maintenance-reminder', { customer_id: 3, interval_months: 6 }, 'createMaintenanceReminder'],
];

test('no success response without a persisted ID, including an absent store', async (t) => {
  for (const store of [null, Object.fromEntries(actions.map(([, , method]) => [method, async () => ({ id: null })]))]) {
    const app = Fastify();
    t.after(() => app.close());
    registerRosAllRoutes(app, { enabled: true, store });
    for (const [path, fields] of actions) {
      const res = await app.inject({ method: 'POST', url: '/api/ros/v2/' + path, payload: { project: 2, ...fields } });
      assert.equal(res.statusCode, 503, path);
      assert.equal(res.json().ok, false);
    }
    const due = await app.inject('/api/ros/v2/recurring/due?project=2');
    assert.equal(due.statusCode, 503);
  }
});

test('reject impossible dates, invalid IDs, fractional amounts and unsafe cents before calling the store', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let writes = 0;
  const store = Object.fromEntries(actions.map(([, , method]) => [method, async () => { writes++; return { id: 1 }; }]));
  registerRosAllRoutes(app, { enabled: true, store });
  for (const [i, override] of [[0, { amount_cents: 0.5 }], [0, { amount_cents: Number.MAX_SAFE_INTEGER + 1 }],
    [0, { amount_cents: true }], [1, { next_due_date: '2027-02-29' }], [1, { price_cents: '8.7' }],
    [2, { job_id: 'bad' }], [2, { interval_months: 0 }]]) {
    const [path, fields] = actions[i];
    const res = await app.inject({ method: 'POST', url: '/api/ros/v2/' + path, payload: { project: 2, ...fields, ...override } });
    assert.equal(res.statusCode, 400, JSON.stringify(override));
  }
  assert.equal(writes, 0);
});

test('an unwired store cannot report a successful save from an interactive page', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  registerRosAllRoutes(app, { enabled: true, store: {} });
  const writes = [
    ['calls/manual', { caller_name: 'Test contact' }],
    ['v2/calls/3/to-job', { title: 'Measure shingles' }],
    ['v2/jobs/3/star', { starred: true }],
    ['v2/jobs/3/notes', { body: 'Left a message' }],
    ['v2/customers', { name: 'Test contact', phone: '859-555-0181' }],
    ['v2/leads/quick', { customer_name: 'Test contact', phone: '859-555-0181', need: 'Repair' }],
    ['v2/capture/attach', { job_id: 3, draft_id: 4 }],
    ['v2/timecards/clock', { job_id: 3, action: 'clock_in' }],
    ['v2/payments/record', { invoice_id: 9, amount_cents: 765, method: 'cash' }],
    ['v2/schedule/assign', { job_id: 3, date: '2027-05-31' }],
    ['books/quick-setup', {}],
    ['businesses/rename', { name: 'Demo Home Services' }],
  ];
  for (const [path, fields] of writes) {
    const res = await app.inject({ method: 'POST', url: '/api/ros/' + path, payload: { project: 2, ...fields } });
    assert.equal(res.statusCode, 503, path + ' ' + res.body);
    assert.equal(res.json().ok, false, path);
  }
});
