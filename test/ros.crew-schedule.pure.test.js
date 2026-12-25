import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { load } from 'cheerio';

const identity = text => text;
const date = '2026-12-14';
const entered = 'Schedule & <crew>';
const job = { id: 44, title: entered, customer_name: 'Schedule', address: entered };
const customers = [{ id: 7, name: entered }];
const vm = { selected_date: date, unscheduled_jobs: [job], modes: [{ key: 'week', label: 'Week' }], view_mode: 'week' };
const pages = [
  ['schedule', 'Schedule', 'Show schedule', { vm, appointments: [] }],
  ['schedule-assign', 'Schedule an Approved Job', 'Add to Schedule', { view: vm }],
  ['dispatch', 'Morning Dispatch Sheet', 'Print Dispatch', { date, view: { stop_count: 1,
    stops: [{ ...job, stop_number: 1, on_my_way_sms: entered, job_href: '/ros/jobs/44?project=5' }] } }],
  ['weather-delay', 'Weather Delay Rescheduler', 'Preview Affected Jobs', {
    moved: false, errorMsg: '', reason: entered, batch: { from_date: date, to_date: '2026-12-15', affected_count: 1,
      items: [{ customer_name: 'Schedule', sms_text: entered, phone: '+15550102000' }] } }],
  ['service-plans', 'Service plans', 'Save reminder', { view: { customers, job: null, canEdit: true,
    canMoney: false, plans: [], reminders: [], changeOrders: [] } }],
  ['recurring-plans', 'Recurring Service Plans', 'Save Service Plan', { view: { customers, due: { due_count: 1 },
    cadence_options: [{ key: 'annual', label: 'Once a Year' }], through_date: date,
    plans: [{ title: entered, cadence: 'annual', cadence_label: 'Once a Year', customer_name: 'Schedule',
      next_due_date: date, price_display: '$51.24', is_due: true }] } }],
  ['reminders', 'Post-Job Check-In Reminders', 'Save Reminder', { view: { customers, due_count: 1,
    reminders: [{ customer_name: 'Schedule', topic: entered, sms_text: entered, sms_href: 'sms:+15550102000?body=Schedule', is_due: true }],
    interval_options: [{ months: 12, label: '1 Year (12 Months)' }] } }],
  ['properties', 'Properties & Work Orders', 'Create Work Order', { view: { count: 1, priorities: ['urgent'],
    cards: [{ id: 32, name: entered, unit_count: 1, open_work_orders_count: 1, href: '/pm/property?id=32' }],
    open_work_orders: [{ id: 44, title: entered, stage: 'scheduled', href: '/ros/jobs/44?project=5' }] } }],
  ['mileage', 'Mileage Log', 'Log Trip', { saved: true, errorMsg: '', vm: { tax_year: 2026, total_miles: 18,
    mileage_rate_note: 'Enter or confirm the current IRS rate with your CPA — RankHub never invents tax rates.',
    entries: [{ from_place: 'Schedule', to_place: entered, miles: 18, note: entered }] } }],
  ['equipment', 'Equipment & Vehicles', 'Add Asset', { view: { kinds: ['truck'], total_count: 1, service_due_count: 0,
    cards: [{ id: 22, name: entered, kind: 'truck', assigned_to: 'Schedule', status_label: 'Ready' }] } }],
];

// Names, values, routes and flags must survive translation exactly, including SMS links.
function controls($) {
  return $('main form, main a, main input, main select, main option, main button').toArray().map(node => {
    const { name, value, action, method, href, selected, required, disabled, type } = node.attribs;
    return { name, value, action, method, href, selected, required, disabled, type };
  });
}
function compile(page) {
  const filename = fileURLToPath(new URL('../views/ros/page-' + page + '.ejs', import.meta.url));
  return ejs.compile(readFileSync(filename, 'utf8'), { filename });
}
const common = { tr: identity, asset: identity, lang: 'en', projectId: 5, brandKey: 'fixture', qs: '?project=5' };
for (const [page, heading, action, fixture] of pages) {
  test('crew translation covers the ' + page + ' body without changing data or submission values', () => {
    const render = compile(page);
    const locals = { ...common, ...fixture };
    const english = render(locals);
    assert.equal(render({ ...locals, crewTr: identity }), english);
    const before = load(english);
    assert.ok(before('main h1').text().includes(heading));
    const crewTr = text => {
      assert.ok(typeof text === 'string' && !text.includes(entered), 'never translate entered data');
      return '‹' + text + '›';
    };
    const html = render({ ...locals, crewTr });
    const after = load(html);
    assert.ok(after('main h1').text().includes('‹' + heading + '›'), heading);
    assert.ok(after('main button').text().includes('‹' + action + '›'), action);
    assert.deepEqual(controls(after), controls(before));
    assert.ok(after('main').text().includes(entered));
    assert.doesNotMatch(html, /<crew>/);
    assert.equal(after('main').text().split('Schedule & <crew>').length, before('main').text().split('Schedule & <crew>').length);
    if (page === 'service-plans') assert.equal(after('input[name=price]').length, 0);
    if (page === 'equipment') {
      assert.equal(after('option[value=truck]').text(), '‹truck›');
      assert.match(after('article').text(), /‹Ready›/);
      assert.doesNotMatch(after('article').text(), /‹Schedule›/);
    }
    if (page === 'properties') assert.equal(after('option[value=urgent]').text(), '‹urgent›');
    if (page === 'recurring-plans') {
      assert.match(after('article').text(), /‹Once a Year›/);
      assert.ok(after('article').text().includes('$51.24'));
    }
    if (page === 'reminders') assert.equal(after('option[value=12]').text(), '‹1 Year (12 Months)›');
  });
}

test('crew translations escape placeholders and preserve the existing Spanish service plan experience', () => {
  const html = compile('schedule-assign')({ ...common, view: vm, crewTr: () => '" onfocus="bad <b>' });
  const $ = load(html);
  assert.equal($('[name=crew_note]').attr('placeholder'), '" onfocus="bad <b>');
  assert.equal($('[onfocus], main b').length, 0);
  const view = { customers, job: null, canEdit: true, plans: [], reminders: [], changeOrders: [] };
  const legacy = compile('service-plans')({ ...common, view, lang: 'es', crewTr: identity });
  assert.match(legacy, /Planes de servicio/);
  assert.match(legacy, /Guardar recordatorio/);
});
