// test/crm.ghl-triggers.pure.test.js — no database. The date arithmetic and filter shape behind Birthday Reminder and Custom
// Date Reminder (GHL-421 / GHL-426), and the catalogue/filters wiring of the seven lane-1 triggers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const tt = await import('../src/crm/time-triggers.js');
const wf = await import('../src/crm/workflows.js');

test('reminderSourceDate: "before" looks ahead, "after" looks back, "on" is today', () => {
  assert.equal(tt.reminderSourceDate('2026-10-19', 'before', 7), '2026-10-26');
  assert.equal(tt.reminderSourceDate('2026-10-19', 'after', 2), '2026-10-17');
  assert.equal(tt.reminderSourceDate('2026-10-19', 'on', 0), '2026-10-19');
  assert.equal(tt.reminderSourceDate('2026-12-30', 'before', 3), '2027-01-02', 'across a year end');
  assert.equal(tt.reminderSourceDate('2028-03-01', 'after', 1), '2028-02-29', 'into a leap day');
});

test('normalizeReminderFilters: canonical shape, plain refusals', () => {
  assert.deepEqual(tt.normalizeReminderFilters('birthday_reminder', {}), { when: 'on', offset_days: '0' });
  assert.deepEqual(tt.normalizeReminderFilters('birthday_reminder', { when: 'before', offset_days: '7' }), { when: 'before', offset_days: '7' });
  assert.deepEqual(tt.normalizeReminderFilters('custom_date_reminder', { field: ' custom.Renewal ', when: 'after', offset_days: '30', repeat: 'yearly' }), { field: 'renewal', when: 'after', offset_days: '30', repeat: 'yearly' });
  assert.equal(tt.normalizeReminderFilters('custom_date_reminder', { field: 'x' }).repeat, 'once');
  assert.equal(tt.normalizeReminderFilters('birthday_reminder', { when: 'on', offset_days: '9' }).offset_days, '0', 'on the date has no offset');
  for (const bad of [{ when: 'before' }, { when: 'after', offset_days: '0' }, { when: 'later' }, { offset_days: 'x' }, { when: 'before', offset_days: '366' }, { when: 'before', offset_days: '-1' }, { field: 'No Spaces' }]) {
    assert.throws(() => tt.normalizeReminderFilters('birthday_reminder', bad), undefined, JSON.stringify(bad));
  }
  assert.throws(() => tt.normalizeReminderFilters('custom_date_reminder', { repeat: 'weekly' }));
});

test('reminderCombos: one reading per distinct (field, when, days, repeat); a custom date with no field reads nothing', () => {
  const def = (type, filters) => JSON.stringify({ trigger: { type, filters }, steps: [] });
  const combos = tt.reminderCombos('birthday_reminder', [def('birthday_reminder', { when: 'before', offset_days: '7' }), def('birthday_reminder', { when: 'before', offset_days: '7' }), def('birthday_reminder', {}), '{not json']);
  assert.deepEqual(combos.map((c) => `${c.when}${c.n}${c.repeat}`).sort(), ['before7yearly', 'on0yearly']);
  assert.deepEqual(tt.reminderCombos('custom_date_reminder', [def('custom_date_reminder', {})]), []);
  assert.equal(tt.reminderCombos('custom_date_reminder', [def('custom_date_reminder', { field: 'renewal' }), def('custom_date_reminder', { field: 'renewal', repeat: 'yearly' })]).length, 2);
});

test('the seven lane-1 triggers are live in the catalogue with config fields; Note Changed stays planned', () => {
  const live = new Set(wf.builderCatalogue().triggers.map((t) => t.key));
  for (const k of ['birthday_reminder', 'custom_date_reminder', 'stale_opportunities', 'opportunity_changed', 'contact_dnd', 'service_booking', 'documents_contracts']) {
    assert.ok(live.has(k), k); assert.ok(wf.TRIGGER_FILTERS[k]?.length, `${k} filters`);
  }
  assert.ok(live.has('note_changed'), 'Note Changed went live in wave 2 lane 9');
  for (const k of ['birthday_reminder', 'custom_date_reminder', 'stale_opportunities']) assert.ok(tt.TIME_TRIGGERS.includes(k), `${k} is scanned`);
  assert.throws(() => wf.validateDefinition({ trigger: { type: 'birthday_reminder', filters: { when: 'before' } }, steps: [] }), /days/i);
  assert.deepEqual(wf.validateDefinition({ trigger: { type: 'birthday_reminder', filters: { when: 'before', offset_days: '3', bogus: 'x' } }, steps: [] }).trigger.filters, { when: 'before', offset_days: '3' });
  assert.doesNotThrow(() => wf.validateDefinition({ trigger: { type: 'note_changed' }, steps: [] }));
});
