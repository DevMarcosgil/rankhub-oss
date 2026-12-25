import test from 'node:test';
import assert from 'node:assert/strict';
import {buildSeasonalContentCalendar} from '../src/seo/aiseo-seasonal-calendar.js';

const trigger = overrides => ({
  label: 'Sample freeze planning window',
  date: '2027-01-05',
  leadDays: 14,
  source: 'Synthetic operator-supplied local maintenance calendar',
  action: 'Draft a cold-weather roof inspection checklist',
  ...overrides,
});
const plan = (...triggers) => ({trade: ' Roof Repair ', region: 'Example County, KY', triggers});

test('uses only supplied local trigger dates, sources, lead times, and draft actions', () => {
  const input = plan(trigger(), trigger({
    label: 'Sample snow preparation window',
    date: '2026-12-20',
    leadDays: '28',
    action: 'Draft a snow-season preparation guide',
    source: 'Synthetic archive: last year’s calls',
  }));
  const result = buildSeasonalContentCalendar(input);
  assert.equal(result.status, 'scheduled');
  assert.equal(result.trade, 'Roof Repair');
  assert.equal(result.region, 'Example County, KY');
  assert.deepEqual(result.entries, [
    {label: 'Sample snow preparation window', triggerDate: '2026-12-20', publishDate: '2026-11-22', leadDays: 28,
      source: 'Synthetic archive: last year’s calls', action: 'Draft a snow-season preparation guide'},
    {label: 'Sample freeze planning window', triggerDate: '2027-01-05', publishDate: '2026-12-22', leadDays: 14,
      source: input.triggers[0].source, action: input.triggers[0].action},
  ]);
  assert.match(result.nextAction, /earliest suggested date/);
  assert.match(result.basis, /not a forecast or a scheduled publication/);
  assert.deepEqual(result, buildSeasonalContentCalendar(input));
  assert.equal(input.trade, ' Roof Repair ');
  assert.equal(input.triggers[1].leadDays, '28');
});

test('handles leap days, daylight-saving boundaries, and stable tied dates', () => {
  const result = buildSeasonalContentCalendar(plan(
    trigger({date: '2028-03-01', leadDays: 1}),
    trigger({date: '2028-03-13', leadDays: 2}),
    trigger({date: '2028-02-29', leadDays: 1}),
    trigger({date: '2028-03-12', leadDays: 1, label: 'Later input on same planned day'}),
  ));
  assert.deepEqual(result.entries.map(({publishDate}) => publishDate), [
    '2028-02-28', '2028-02-29', '2028-03-11', '2028-03-11',
  ]);
  assert.equal(result.entries[3].label, 'Later input on same planned day');
});

test('refuses impossible dates (including date-time strings) and no/invalid lead times', () => {
  for (const date of ['2027-02-29', '2027-04-31', '2027-13-01', '2027-1-01', '2027-05-00', '2027-05-01T00:00:00Z', '0000-01-01', null]) {
    const result = buildSeasonalContentCalendar(plan(trigger({date})));
    assert.equal(result.status, 'invalid', String(date));
    assert.deepEqual(result.issues.map(x => x.field), ['triggers[0].date']);
    assert.deepEqual(result.entries, []);
  }
  for (const leadDays of [0, -1, 367, 1.5, '1.5', '1e1', true, null, [], '']) {
    const result = buildSeasonalContentCalendar(plan(trigger({leadDays})));
    assert.equal(result.status, 'invalid', String(leadDays));
    assert.deepEqual(result.issues.map(x => x.field), ['triggers[0].leadDays']);
  }
});

test('reports every missing input with a field path and does not return a partial calendar', () => {
  const result = buildSeasonalContentCalendar({
    trade: '', region: '  ', triggers: [trigger(), trigger({source: ' ', action: null}), null],
  });
  assert.equal(result.status, 'invalid');
  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.issues.map(x => x.field), [
    'trade', 'region', 'triggers[1].source', 'triggers[1].action', 'triggers[2]',
  ]);
  assert.ok(buildSeasonalContentCalendar(null).issues.some(x => x.field === 'triggers'));
  assert.ok(buildSeasonalContentCalendar(plan(...Array.from({length: 53}, () => trigger()))).issues.some(x => x.field === 'triggers'));
});

test('stops repeated actions while allowing distinct draft topics for one trigger', () => {
  const valid = buildSeasonalContentCalendar(plan(trigger(), trigger({action: 'Draft another topic'})));
  const duplicate = buildSeasonalContentCalendar(plan(trigger(), trigger({
    label: 'sample freeze  planning window',
    action: 'draft a cold-weather roof inspection checklist',
    leadDays: 30,
  })));
  assert.equal(valid.entries.length, 2);
  assert.deepEqual(duplicate.issues.map(x => x.field), ['triggers[1]']);
});

test('handles civil date limits without producing unsupported years', () => {
  const earliest = buildSeasonalContentCalendar(plan(trigger({date: '0001-01-02', leadDays: 1})));
  assert.equal(earliest.entries[0].publishDate, '0001-01-01');
  const invalid = buildSeasonalContentCalendar(plan(trigger({date: '0001-01-01', leadDays: 1})));
  assert.deepEqual(invalid.issues.map(x => x.field), ['triggers[0].leadDays']);
});
