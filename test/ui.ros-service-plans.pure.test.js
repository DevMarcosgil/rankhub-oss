import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { translator } from '../src/i18n.js';
import { priceToCents, createSubmission } from '../public/ros-service-plans.js';

const asset = (path) => path;
const file = (path) => fileURLToPath(new URL('../' + path, import.meta.url));
const view = {
  canEdit: true, canEditJobs: true, canMoney: true, canEditMoney: true,
  job: { id: 15, job_code: 'J15', customer_name: 'A & B', customer_id: 5 },
  customers: [{ id: 5, name: 'A & B' }, { id: 7, name: 'Other person' }],
  plans: [{ id: 11, customer_id: 5, customer_name: 'A & B', title: '<script>Bad</script>', price_cents: 2599,
    cadence: 'semi_annual', next_due_date: '2027-05-01', active: true }],
  reminders: [{ id: 12, job_id: 15, customer_id: 5, customer_name: 'A & B', topic: 'Roof check', interval_months: 6, due_date: '2027-06-30' }],
  changeOrders: [{ id: 13, job_id: 15, description: 'Extra plywood', reason: 'Rot', amount_cents: 121003, status: 'pending_approval' }],
};
const render = (updates = {}, lang = 'en') => ejs.renderFile(file('views/ros/page-service-plans.ejs'),
  { asset, projectId: 2, lang, tr: translator(lang), view: { ...view, ...updates } });

test('service records reopen in their job and customer context, with safe text and exact amounts', async () => {
  const html = await render();
  for (const value of ['&lt;script&gt;Bad&lt;/script&gt;', 'A &amp; B', 'J15', '$25.99', 'Every 6 months',
    'May 1, 2027', 'Roof check', 'Jun 30, 2027', 'Extra plywood', 'Rot', '$1,210.03', 'Pending approval',
    '/api/ros/v2/jobs/15/change-orders', '/api/ros/v2/customers/maintenance-reminder', '/api/ros/v2/recurring/plans']) {
    assert.ok(html.includes(value), value);
  }
  assert.doesNotMatch(html, /Other person|<script>Bad|javascript:|\bon\w+=| style=|>null<|>undefined</i);
  assert.equal((html.match(/<main\b/g) || []).length, 1);
  assert.equal((html.match(/name="customer_id" value="5"/g) || []).length, 2);
  assert.match(html, /name="job_id" value="15"/);
});

test('phone controls have visible labels, live feedback, focus states and an accessible hit area', async () => {
  const html = await render({ job: null });
  assert.match(html, /Other person/);
  assert.doesNotMatch(html, /\/change-orders|Extra plywood|name="job_id"/);
  for (const [, id] of html.matchAll(/<(?:input|select|textarea)\b[^>]*\bid="([^"]+)"/g)) {
    assert.ok(html.includes('for="' + id + '"'), id);
  }
  assert.equal((html.match(/role="status"/g) || []).length, 2);
  const css = readFileSync(file('public/ros-service-plans.css'), 'utf8');
  assert.match(css, /:focus-visible/);
  assert.match(css, /min-height:\s*48px/);
  assert.match(css, /font-size:\s*16px/);
});

test('readers see saved rows, no dollar amounts or price controls without permission', async () => {
  const readOnly = await render({ canEdit: false, canEditJobs: false });
  assert.match(readOnly, /Extra plywood/);
  assert.doesNotMatch(readOnly, /<form\b/);
  const readMoney = await render({ canEditMoney: false });
  assert.match(readMoney, /\$25\.99/);
  assert.doesNotMatch(readMoney, /name="price"|\/change-orders/);
  const noMoney = await render({ canMoney: false });
  assert.doesNotMatch(noMoney, /\$|name="price"|\/change-orders|Extra plywood/);
  assert.match(noMoney, /\/recurring\/plans/);
});

test('service forms do not submit without a linked customer, and Spanish localizes UI, not saved data', async () => {
  const empty = await render({ job: null, customers: [], plans: [], reminders: [] });
  assert.match(empty, /\/ros\/customers\?project=2/);
  assert.doesNotMatch(empty, /<form\b/);
  const es = await render({}, 'es');
  assert.match(es, /lang="es"/);
  assert.match(es, /Guardar recordatorio/);
  assert.match(es, /Pendiente de aprobación/);
  assert.match(es, /Roof check/);
});

test('dollars are converted into positive integer cents without rounding extra digits', () => {
  assert.equal(priceToCents(' 1,210.03 '), 121003);
  assert.equal(priceToCents('0.29'), 29);
  assert.equal(priceToCents('15.5'), 1550);
  assert.equal(priceToCents(''), null);
  for (const bad of ['0', '-4', '1,23', '1e4', '0.999', '999999999999999999']) {
    assert.throws(() => priceToCents(bad));
  }
});

test('no false success on a missing id or dropped request, same request id on retry, new id on edit', async () => {
  const requests = [];
  const send = createSubmission('/api/ros/v2/recurring/plans', 'plan', async (url, options) => {
    assert.equal(url, '/api/ros/v2/recurring/plans');
    assert.equal(options.headers['X-CSRF-Token'], 'fixture');
    assert.equal(options.method, 'POST');
    assert.equal(options.credentials, 'same-origin');
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) throw new Error('offline');
    return { ok: true, json: async () => ({ ok: true, plan: { id: requests.length < 3 ? null : 52 } }) };
  });
  await assert.rejects(send({ project: 2, title: 'A' }, 'fixture'));
  await assert.rejects(send({ project: 2, title: 'A' }, 'fixture'));
  assert.equal(await send({ project: 2, title: 'A' }, 'fixture'), 52);
  assert.equal(await send({ project: 2, title: 'B' }, 'fixture'), 52);
  assert.match(requests[0].request_id, /^[a-f0-9-]{36}$/);
  assert.equal(requests[0].request_id, requests[2].request_id);
  assert.notEqual(requests[2].request_id, requests[3].request_id);
});

test('service links preserve project and job and disappear for restricted users', () => {
  for (const name of ['job', 'customers', 'schedule']) {
    const template = readFileSync(file('views/ros/page-' + name + '.ejs'), 'utf8');
    const data = {
      asset, projectId: 2, lang: 'es', tr: translator('es'), jobView: { id: 15 }, photos: [], appointments: [],
      vm: { count: 0, cards: [], filters: [], modes: [], unscheduled_jobs: [] },
    };
    const page = (canUseServicePlans) => ejs.render(template, { ...data, canUseServicePlans }, { includer: () => ({ template: ' ' }) });
    assert.match(page(true), /\/ros\/service-plans\?project=2/);
    if (name === 'customers') assert.ok(page(true).includes('>'+data.tr('Customers')+'<'));
    if (name === 'job') assert.match(page(true), /project=2&amp;job=15/);
    assert.doesNotMatch(page(false), /\/ros\/service-plans/);
  }
});
