import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { load } from 'cheerio';
import { SETTINGS_ADMIN_GROUPS } from '../src/ros/ros-settings-engine.js';

const entered = 'Settings & <crew>';
const identity = s => s;
function render(name, view, title) {
  const filename = fileURLToPath(new URL('../views/ros/page-' + name + '.ejs', import.meta.url));
  const template = ejs.compile(readFileSync(filename, 'utf8'), { filename });
  const locals = { view, title, projectId: 9, qs: '?project=9', asset: identity, brandKey: 'default', lang: 'en', tr: identity };
  const english = template(locals);
  assert.equal(template({ ...locals, crewTr: identity }), english);
  const translated = template({ ...locals, crewTr: key => {
    assert.equal(typeof key, 'string');
    assert.ok(!key.includes(entered) && !key.includes('$'), 'entered text and amounts are never translated');
    return '‹' + key + '›';
  } });
  const before = load(english);
  const after = load(translated);
  const controls = $ => $('main form, main a, main input, main select, main button, main option').toArray().map(el => {
    const { name, action, href, method, type, value, selected, required, maxlength } = el.attribs;
    return { name, action, href, method, type, value, selected, required, maxlength };
  });
  assert.deepEqual(controls(after), controls(before));
  assert.doesNotMatch(translated, /<crew>/);
  return after;
}

test('settings translates navigation and fixed confirmations, preserving business names', () => {
  const $ = render('settings', { active_business_name: entered, flash: 'Business name saved.',
    businesses: [{ id: 9, name: 'Settings' }, { id: 11, name: entered }], groups: SETTINGS_ADMIN_GROUPS });
  assert.equal($('main h1').text(), '‹Settings & Admin›');
  assert.equal($('main .ros-tab').first().text(), 'Settings');
  assert.equal($('main input[name=name]').attr('value'), entered);
  assert.equal($('main [role=status]').text(), '‹Business name saved.›');
  for (const group of SETTINGS_ADMIN_GROUPS) {
    assert.ok($('main').text().includes('‹' + group.title + '›'));
    for (const link of group.links) assert.ok($('main').text().includes('‹' + link.label + '›'));
  }
});

test('company setup translates palette and readiness labels while preserving unknown notices', () => {
  const $ = render('settings-company', { settings: { company_name: 'Business Name', address: entered, brand_key: 'default' },
    palettes: [{ key: 'default', label: 'Slate & Navy' }], error: entered, flash: 'Settings', has_saved_logo: true,
    branding_check: { ok: false, issues: ['Company name is missing for this business.'] } });
  assert.equal($('main h1').text(), '‹My Business & Proposal Branding›');
  assert.equal($('main [role=alert]').text(), entered);
  assert.equal($('main [role=status]').text(), 'Settings');
  assert.equal($('main option:selected').text(), '‹Slate & Navy›');
  assert.equal($('main li').text(), '‹Company name is missing for this business.›');
  assert.match($('main').text(), /‹Logo Saved›/);
});

test('pipeline labels localize without changing custom stages, opportunities or contacts', () => {
  const $ = render('pipeline', { active_pipeline: { name: 'Pipeline' }, stages: [{ id: 7, name: 'Open Value',
    deals: [{ id: 10, title: entered, contact_name: 'Open Deals', contact_href: '/ros/customers/8?project=9',
      status: 'won', amount_display: '$10.05' }] }] });
  assert.equal($('main h1').text(), 'Pipeline');
  assert.equal($('main h2').text(), 'Open Value');
  assert.equal($('main article strong').text(), entered);
  assert.equal($('main article a').text(), 'Open Deals');
  assert.equal($('main article .ros-amount').text(), '$10.05');
  assert.match($('main').text(), /‹Open Deals›/);
  assert.match($('main article').text(), /‹won›/);
  assert.match(render('pipeline', {})('main').text(), /‹No pipeline stages configured for this project yet\.›/);
});

test('daily receipt report preserves deposit values and date fields', () => {
  const $ = render('report', { kind: 'eod', date: '2026-12-14', summary: { payment_count: 2,
    breakdown: [{ label: 'Checks', display: '$13.50' }], bank_deposit_display: '$13.50', grand_total_display: '$13.50' } }, 'Daily receipts');
  assert.equal($('main h1').text(), '‹Daily receipts›');
  assert.match($('main').text(), /‹Checks›\$13\.50/);
  assert.match($('main').text(), /‹Cash and checks›\$13\.50/);
});

test('vendor reports keep names and payments and distinguish W-9 status', () => {
  const $ = render('report', { kind: '1099', started: true, year: 2026, rows: [
    { name: 'Paid', paid: '3.00', card: '0.00', w9: true }, { name: entered, paid: '2.00', card: '1.00' }] }, '1099 vendor payments');
  assert.equal($('main h3').first().text(), 'Paid');
  assert.equal($('main h3').last().text(), entered);
  assert.match($('main').text(), /‹Paid› \$3\.00/);
  assert.match($('main').text(), /‹W-9 on file›/);
  assert.match($('main').text(), /‹W-9 missing›/);
});

test('year-end reports retain the readiness branch and financial figures', () => {
  const view = { kind: 'year', year: 2026 };
  const title = 'Year-end summary';
  assert.match(render('report', view, title)('main').text(), /‹Open Books›/);
  const $ = render('report', { ...view, started: true, live: true,
    totals: { income: '30.00', costs: '20.00', expenses: '2.00', net: '8.00' } }, title);
  assert.match($('main').text(), /‹Net income›\$8\.00/);
  assert.match($('main').text(), /‹Open full report›/);
});
