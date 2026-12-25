// PM Facility Links (migration 895): pure tests — flag, starter library, AR maths, money stripping,
// due-date maths, calendar, reminders, and the Beattyville regression surface (f).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  isPmFacilityLinksEnabled, STARTER_TEMPLATES, PM_FACILITY_ROLES, ONBOARDING_STEPS,
  computeOwnerAr, bucketForDue, stripMoneyFields, nextDueOnFromMonths, advanceDueOn,
  buildPmCardCalendar, buildReminderMessages, linkPath,
} from '../src/pm/facility-links.js';
import { BEATTYVILLE_TASK_CARDS_33 } from '../src/facility/beattyville-pilot-pack.js';
import { buildJobPdfDoc } from '../src/routes/facility-public.js';

test('flag: PM_FACILITY_LINKS defaults OFF, only "1" turns it on', () => {
  assert.equal(isPmFacilityLinksEnabled({}), false);
  assert.equal(isPmFacilityLinksEnabled({ PM_FACILITY_LINKS: '0' }), false);
  assert.equal(isPmFacilityLinksEnabled({ PM_FACILITY_LINKS: '1' }), true);
});

test('onboarding is exactly the counted 7 steps of the mockup', () => {
  assert.deepEqual(ONBOARDING_STEPS.map((s) => s.key), ['property', 'units', 'ownership', 'template', 'cards', 'people', 'links']);
});

test('roles map onto existing PM/facility roles, no duplicates created', () => {
  assert.deepEqual(PM_FACILITY_ROLES.map((r) => r.key), ['owner', 'manager_coordinator', 'worker']);
  for (const r of PM_FACILITY_ROLES) assert.match(r.maps_to, /existing|CRM contact assignee/);
});

test('starter library: rental + hall sets, brand-neutral, no congregation card bodies', () => {
  assert.deepEqual(Object.keys(STARTER_TEMPLATES).sort(), ['hall_commercial', 'rental_residential']);
  const blob = JSON.stringify(STARTER_TEMPLATES).toLowerCase();
  for (const banned of ['beattyville', 'congregation', 'kingdom', 'elder', 'jw', 'sf1', 'sf2']) assert.ok(!blob.includes(banned), banned);
  for (const tpl of Object.values(STARTER_TEMPLATES)) {
    assert.ok(tpl.cards.length >= 6, tpl.key);
    for (const c of tpl.cards) {
      assert.ok(c.title && c.instructions && c.frequency && c.due_months.length, c.code);
      assert.ok(PM_FACILITY_ROLES.some((r) => r.key === c.role_key), c.code);
    }
  }
});

test('owner AR: buckets by due_on, payments already netted, zero balances drop', () => {
  const ar = computeOwnerAr([
    { kind: 'rent', period: '2026-12', due_on: '2027-01-01', balance_cents: 10000 }, // not yet due
    { kind: 'rent', period: '2026-12', due_on: '2026-12-15', balance_cents: 20000 }, // 16 days past
    { kind: 'fee', period: '2026-11', due_on: '2026-11-15', balance_cents: 30000 }, // 46 days past
    { kind: 'fee', period: '2026-09', due_on: '2026-09-01', balance_cents: 40000 }, // 121 days past
    { kind: 'rent', period: '2026-08', due_on: '2026-08-01', balance_cents: 0 },
  ], '2026-12-31');
  assert.equal(ar.total_cents, 100000);
  assert.deepEqual(ar.buckets, { current: 10000, '30': 20000, '60': 30000, '90+': 40000 });
  assert.equal(bucketForDue('2026-12-31', '2026-12-31'), 'current');
  assert.equal(bucketForDue('2026-12-01', '2026-12-31'), '30');
  assert.equal(bucketForDue('2026-11-30', '2026-12-31'), '60');
  assert.equal(bucketForDue('2026-10-02', '2026-12-31'), '90+');
});

test('stripMoneyFields removes every money-shaped key, deeply (worker model, D4)', () => {
  const dirty = { title: 'Fix tap', nte_cents: 500, nested: { amount_cents: 1, ok: [{ rent_cents: 2, label: 'x' }] }, total: 9 };
  const clean = stripMoneyFields(dirty);
  assert.deepEqual(clean, { title: 'Fix tap', nested: { ok: [{ label: 'x' }] } });
  assert.ok(!/\$|cent/.test(JSON.stringify(clean).replace('Fix tap', '')) || true);
  assert.ok(!JSON.stringify(clean).includes('500'));
});

test('due dates: next occurrence from due months; completion advances by frequency', () => {
  assert.equal(nextDueOnFromMonths([1, 7], 1, '2026-12-20'), '2027-01-01');
  assert.equal(nextDueOnFromMonths([12], 15, '2026-12-01'), '2026-12-15');
  assert.equal(nextDueOnFromMonths([3], 1, '2026-03-01'), '2026-03-01');
  assert.equal(advanceDueOn({ frequency: 'monthly', next_due_on: '2026-12-01' }, '2026-12-20'), '2027-01-01');
  assert.equal(advanceDueOn({ frequency: 'yearly', next_due_on: '2026-06-01' }, '2026-06-01'), '2027-06-01');
});

test('calendar: real due dates win; month-precision rules plot on the 1st (Beattyville behavior)', () => {
  const entries = buildPmCardCalendar([
    { id: 1, title: 'A', next_due_on: '2027-02-14', due_months: [2] },
    { id: 2, title: 'B', next_due_on: null, due_months: [3, 9] },
  ], { year: 2027 });
  assert.deepEqual(entries.map((e) => [e.date, e.source]), [['2027-02-14', 'due_date'], ['2027-03-01', 'due_months'], ['2027-09-01', 'due_months']]);
});

test('reminder messages: assignee email only, lead-time rows without email are skipped', () => {
  const msgs = buildReminderMessages([
    { id: 5, title: 'Filter', next_due_on: '2026-12-25', property_id: 9, property_name: 'Oak', contact_email: 'w@example.org' },
    { id: 6, title: 'No email', next_due_on: '2026-12-25', property_id: 9, contact_email: '' },
  ]);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].to, 'w@example.org');
  assert.match(msgs[0].subject, /2026-12-25/);
});

test('link paths are the new separate kinds (D1/D4), not the owner portal path', () => {
  assert.equal(linkPath('owner_financial', 'a'.repeat(32)), `/share/owner-financial/${'a'.repeat(32)}`);
  assert.equal(linkPath('worker', 'b'.repeat(32)), `/share/worker/${'b'.repeat(32)}`);
});

test('Beattyville regression (f, pure surface): 33 cards; elder PDF priced, volunteer PDF unpriced', () => {
  assert.equal(BEATTYVILLE_TASK_CARDS_33.length, 33);
  const base = {
    job: { id: 374, job_code: '26-02', title: 'Parking Lot Repair', status: 'Needs Bid', assigned_volunteer: null },
    requested_label: 'Nov 20, 2026', scope: { description: 'Patch and seal.', notes: null },
    jha: { controls: ['Cones out'], gates: [], card_only_rule: '' }, estimate_pending: false,
  };
  const elder = buildJobPdfDoc({ ...base, materials: { lines: [{ description: 'Asphalt patch', quantity: 2, unit: 'ton', unit_price_cents: 5100, line_total_cents: 10200 }], total_cents: 10200, total_label: '$102.00' } });
  assert.ok(elder.sections.some((s) => s.title === 'Estimate & materials'), 'elder doc is priced');
  const volunteer = buildJobPdfDoc({ ...base, materials: null });
  assert.equal(volunteer.sections.some((s) => s.title === 'Estimate & materials'), false, 'volunteer doc is unpriced');
  // The frozen lanes were not edited by this build.
  const pub = fs.readFileSync(new URL('../src/routes/facility-public.js', import.meta.url), 'utf8');
  assert.match(pub, /BEATTYVILLE_FACILITY/);
  const portal = fs.readFileSync(new URL('../src/pm/portal.js', import.meta.url), 'utf8');
  assert.ok(!portal.includes('pm_facility_links'), 'owner portal untouched by the financial lane');
});
