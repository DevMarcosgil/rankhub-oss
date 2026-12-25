// test/crm.workflow-tools.pure.test.js - no database. The workflow engine's formatter steps, Split, Drip, the time
// window, the Scheduler trigger and find-and-replace (GHL parity wave 2, lane 9), against src/crm/workflow-tools.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const T = await import('../src/crm/workflow-tools.js');

const NY = 'America/New_York';
const at = (y, mo, d, h = 0, mi = 0) => T.parseDate(`${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')} ${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`, NY);

test('variables: {{var.x}} and {{trigger.a.b}} resolve, unknown names are empty, a merge is capped', () => {
  const ctx = { vars: { total: 42, list: [1, 2] }, data: { email: 'a@b.co' } };
  assert.equal(T.applyVars('Total {{var.total}} for {{ trigger.data.email }}', ctx), 'Total 42 for a@b.co');
  assert.equal(T.applyVars('{{var.list}}', ctx), '[1,2]');
  assert.equal(T.applyVars('x{{var.nope}}y {{trigger.data.nope}}', ctx), 'xy ');
  assert.equal(T.applyVars('no tokens', ctx), 'no tokens');
  assert.equal(T.applyVars('{{var.__proto__}}', {}), '', 'prototype keys never resolve');
  const out = T.mergeVars({ a: 1 }, { Bad: 'x', ok_1: 'y', '1x': 'z' });
  assert.deepEqual(out.vars, { ok_1: 'y' }, 'only valid names are stored');
  assert.equal(out.a, 1);
  let c = {};
  for (let i = 0; i < 60; i++) c = T.mergeVars(c, { [`v${i}`]: i });
  assert.equal(Object.keys(c.vars).length, 40, 'a run keeps at most 40 variables');
});

test('dates: parse, format and shift keep the wall clock across daylight saving', () => {
  assert.equal(T.parseDate('2026-02-30', NY), null, 'a day that does not exist');
  assert.equal(T.parseDate('13/45/2026', NY), null);
  assert.equal(T.formatDate(T.parseDate('2026-03-07 09:30', NY), 'dddd, MMM D YYYY h:mm A', NY), 'Saturday, Mar 7 2026 9:30 AM');
  // One day after 09:00 on Mar 7 is 09:00 on Mar 8 (the 23-hour day), not 10:00.
  const next = T.shiftDate(T.parseDate('2026-03-07 09:00', NY), 1, 'days', NY);
  assert.equal(T.formatDate(next, 'YYYY-MM-DD HH:mm', NY), '2026-03-08 09:00');
  // Hours are elapsed time.
  assert.equal(T.shiftDate(T.parseDate('2026-03-07 09:00', NY), 24, 'hours', NY) - T.parseDate('2026-03-07 09:00', NY), 86400000);
  // End of month: Jan 31 + 1 month = Feb 28.
  assert.equal(T.formatDate(T.shiftDate(T.parseDate('2027-01-31', NY), 1, 'months', NY), 'YYYY-MM-DD', NY), '2027-02-28');
  assert.equal(T.dateFormat('2026-10-19', { op: 'add', amount: '10', unit: 'days', format: 'MM/DD/YYYY' }, NY), '10/29/2026');
  assert.equal(T.dateFormat('2026-10-19', { op: 'subtract', amount: '1', unit: 'months', format: 'YYYY-MM-DD' }, NY), '2026-09-19');
  assert.equal(T.dateFormat('2026-10-19', { op: 'diff_days', other: '2026-10-29' }, NY), 10);
  assert.equal(T.dateFormat('2026-10-19', { op: 'compare', other: '2026-10-29' }, NY), 'before');
  assert.equal(T.dateFormat('2026-10-19', { op: 'weekday' }, NY), 'Monday');
  assert.equal(T.dateFormat('not a date', { op: 'format' }, NY), '');
  assert.throws(() => T.dateFormat('2026-10-19', { op: 'add', amount: 'x' }, NY), /Amount/);
  assert.throws(() => T.dateFormat('2026-10-19', { op: 'nonsense' }, NY), /Choose/);
});

test('text formatter', () => {
  const f = (input, cfg) => T.textFormat(input, cfg);
  assert.equal(f('  hello World ', { op: 'trim' }), 'hello World');
  assert.equal(f('jOHN o\'neil-smith', { op: 'titlecase' }), "John O'Neil-Smith");
  assert.equal(f('a-b-c', { op: 'replace_all', a: '-', b: '+' }), 'a+b+c');
  assert.equal(f('a-b-c', { op: 'replace', a: '-', b: '+' }), 'a+b-c');
  assert.equal(f('Ann Lee', { op: 'split', a: ' ', b: '1' }), 'Lee');
  assert.equal(f('Ann Lee', { op: 'split', a: ' ', b: '-1' }), 'Lee');
  assert.equal(f('write to Bob.Smith@Example.com today', { op: 'extract_email' }), 'bob.smith@example.com');
  assert.equal(f('Total: $1,250.50 due', { op: 'extract_number' }), '1250.50');
  assert.equal(f('abcdef', { op: 'slice', a: '1', b: '3' }), 'bc');
  assert.equal(f('a b&c', { op: 'url_encode' }), 'a%20b%26c');
  assert.equal(f('x', { op: 'prefix', a: 'Mr ' }), 'Mr x');
  assert.equal(f('abc', { op: 'length' }), 3);
  assert.throws(() => f('x', { op: '' }), /Choose/);
});

test('number formatter and math', () => {
  const n = T.numberFormat;
  assert.equal(n('$1,234.567', { op: 'to_number' }), 1234.567);
  assert.equal(n('abc', { op: 'to_number' }), '', 'not a number is empty, not NaN');
  assert.equal(n('2.5', { op: 'round' }), 3);
  assert.equal(n('3.14159', { op: 'fixed', places: '2' }), '3.14');
  assert.equal(n('1234567.891', { op: 'thousands', places: '1' }), '1,234,567.9');
  assert.equal(n('1999.5', { op: 'currency' }), '$1,999.50');
  assert.equal(n('(859) 555-0142', { op: 'phone_e164' }), '+18595550142');
  assert.equal(n('1-859-555-0142', { op: 'phone_national' }), '(859) 555-0142');
  assert.equal(n('555-0142', { op: 'phone_e164' }), '', 'seven digits is not a number we can format');
  assert.equal(n('x', { op: 'random', min: '5', max: '5' }, () => 0.99), 5);
  assert.equal(n('x', { op: 'random', min: '1', max: '10' }, () => 0), 1);
  assert.equal(n('x', { op: 'random', min: '1', max: '10' }, () => 0.999), 10);
  assert.throws(() => n('x', { op: 'random', min: '9', max: '1' }), /below/);
  const m = (cfg) => T.mathOp(cfg);
  assert.equal(m({ op: 'add', a: '0.1', b: '0.2' }), 0.3, 'no float dust');
  assert.equal(m({ op: 'divide', a: '10', b: '4' }), 2.5);
  assert.equal(m({ op: 'divide', a: '10', b: '3', places: '2' }), 3.33);
  assert.equal(m({ op: 'percent_of', a: '15', b: '200' }), 30);
  assert.equal(m({ op: 'multiply', a: 'x', b: '2' }), '');
  assert.throws(() => m({ op: 'divide', a: '1', b: '0' }), /zero/);
  assert.throws(() => m({ op: 'power', a: '2', b: '1000' }), /100/);
  assert.equal(m({ op: 'add_days', a: '2026-10-19', b: '12' }), '2026-10-31');
  assert.equal(m({ op: 'add_days', a: '2026-10-19', b: '-19' }), '2026-09-30');
});

test('array formatter', () => {
  const a = T.arrayFormat;
  assert.equal(a('[3,1,2]', { op: 'count' }), 3);
  assert.deepEqual(a('3, 1, 2', { op: 'sort' }), ['1', '2', '3']);
  assert.deepEqual(a('[10,9,100]', { op: 'sort_desc' }), [100, 10, 9]);
  assert.equal(a('[1,2,3.5]', { op: 'sum' }), 6.5);
  assert.equal(a('[1,2,3,4]', { op: 'average' }), 2.5);
  assert.equal(a('a,b,a,c', { op: 'unique' }).length, 3);
  assert.equal(a('a,b,c', { op: 'join', a: ' | ' }), 'a | b | c');
  assert.equal(a('a,b,c', { op: 'nth', a: '-1' }), 'c');
  assert.equal(a('', { op: 'first' }), '');
  const rows = [{ name: 'Ann', city: 'Richmond' }, { name: 'Bo', city: 'Lexington' }, { name: 'Cy', city: 'Richmond' }];
  assert.deepEqual(a(rows, { op: 'pluck', a: 'name' }), ['Ann', 'Bo', 'Cy']);
  assert.equal(a(rows, { op: 'filter_equals', a: 'city', b: 'Richmond' }).length, 2);
  assert.equal(a(rows, { op: 'exclude_equals', a: 'city', b: 'Richmond' }).length, 1);
  assert.equal(a(rows, { op: 'find', a: 'name', b: 'Bo' }).city, 'Lexington');
  assert.equal(a('x,y', { op: 'includes', a: 'y' }), 'yes');
  assert.throws(() => a(Array.from({ length: 6000 }, (_, i) => i), { op: 'count' }), /5,000/);
  assert.throws(() => a('a', { op: 'zzz' }), /Choose/);
});

test('split A/B: stable per run and step, and the share lands near the percentage', () => {
  assert.equal(T.splitPath(50, 7, 's1'), T.splitPath(50, 7, 's1'), 'the same run takes the same path every time');
  let a = 0; const N = 4000;
  for (let i = 1; i <= N; i++) if (T.splitPath(30, i, 'sp') === 'a') a++;
  assert.ok(a / N > 0.26 && a / N < 0.34, `30% split sent ${(a / N * 100).toFixed(1)}% to A`);
  for (let i = 1; i <= 200; i++) { assert.equal(T.splitPath(0, i, 'x'), 'b'); assert.equal(T.splitPath(100, i, 'x'), 'a'); }
});

test('drip: a batch per interval, the rest wait for the next window', () => {
  const H = 3600000;
  let st = null; const out = [];
  for (let i = 0; i < 5; i++) { const d = T.dripDecide(st, 2, H, 1000 + i); out.push(d.release); if (d.release) st = d.state; else assert.equal(d.until, 1000 + H); }
  assert.deepEqual(out, [true, true, false, false, false]);
  const later = T.dripDecide(st, 2, H, 1000 + H); // the window ended: a fresh one starts
  assert.equal(later.release, true);
  assert.deepEqual(later.state, { windowStart: 1000 + H, released: 1 });
});

test('time window: inside releases, outside waits for the next open slot in the workspace zone', () => {
  const win = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '09:00', end: '17:00' };
  const mon10 = at(2026, 10, 19, 10);          // Monday 10:00
  assert.equal(T.nextWindowOpen(win, mon10, NY), null);
  const mon18 = at(2026, 10, 19, 18);          // after hours: Tuesday 09:00
  assert.equal(T.formatDate(T.nextWindowOpen(win, mon18, NY), 'dddd HH:mm', NY), 'Tuesday 09:00');
  const mon07 = at(2026, 10, 19, 7);           // before opening: today 09:00
  assert.equal(T.formatDate(T.nextWindowOpen(win, mon07, NY), 'dddd HH:mm', NY), 'Monday 09:00');
  const fri18 = at(2026, 10, 23, 18);          // Friday evening: Monday 09:00
  assert.equal(T.formatDate(T.nextWindowOpen(win, fri18, NY), 'dddd HH:mm', NY), 'Monday 09:00');
  const sat = at(2026, 10, 24, 12);
  assert.equal(T.formatDate(T.nextWindowOpen(win, sat, NY), 'dddd HH:mm', NY), 'Monday 09:00');
  assert.equal(T.nextWindowOpen(win, at(2026, 10, 19, 17, 0), NY) > at(2026, 10, 19, 17, 0), true, 'the end minute is closed');
  assert.equal(T.nextWindowOpen(null, mon18, NY), null, 'no window means always open');
  // Across the autumn change the opening stays 09:00 on the wall clock.
  const sat1101 = at(2026, 10, 31, 12);
  assert.equal(T.formatDate(T.nextWindowOpen(win, sat1101, NY), 'dddd YYYY-MM-DD HH:mm', NY), 'Monday 2026-11-02 09:00');
  assert.deepEqual(T.normalizeWindow({ days: [1, 3], start: '08:00', end: '12:00' }), { days: [1, 3], start: '08:00', end: '12:00' });
  assert.throws(() => T.normalizeWindow({ days: [], start: '09:00', end: '17:00' }), /at least one day/);
  assert.throws(() => T.normalizeWindow({ days: ['mon'], start: '17:00', end: '09:00' }), /end after/);
  assert.throws(() => T.normalizeWindow({ days: ['mon'], start: '9am', end: '5pm' }), /HH:MM/);
});

test('scheduler: interval, daily, weekly and monthly next-fire times', () => {
  assert.throws(() => T.normalizeSchedule({ frequency: 'interval', every: '5' }), /15 to 10080/);
  assert.throws(() => T.normalizeSchedule({ frequency: 'hourly' }), /how often/);
  assert.throws(() => T.normalizeSchedule({ frequency: 'monthly', day_of_month: '31' }), /1 to 28/);
  const base = at(2026, 10, 19, 8, 30);
  assert.equal(T.nextFire({ frequency: 'interval', every: '60' }, base, NY), base + 3600000);
  assert.equal(T.formatDate(T.nextFire({ frequency: 'daily', at_time: '09:00' }, base, NY), 'YYYY-MM-DD HH:mm', NY), '2026-10-19 09:00');
  assert.equal(T.formatDate(T.nextFire({ frequency: 'daily', at_time: '08:00' }, base, NY), 'YYYY-MM-DD HH:mm', NY), '2026-10-20 08:00');
  assert.equal(T.formatDate(T.nextFire({ frequency: 'weekly', weekday: 'fri', at_time: '07:15' }, base, NY), 'dddd YYYY-MM-DD HH:mm', NY), 'Friday 2026-10-23 07:15');
  assert.equal(T.formatDate(T.nextFire({ frequency: 'monthly', day_of_month: '1', at_time: '06:00' }, base, NY), 'YYYY-MM-DD HH:mm', NY), '2026-11-01 06:00');
  // Strictly after: the fire that just ran is not returned again.
  const nine = at(2026, 10, 19, 9, 0);
  assert.equal(T.formatDate(T.nextFire({ frequency: 'daily', at_time: '09:00' }, nine, NY), 'YYYY-MM-DD', NY), '2026-10-20');
});

test('find and replace: settings and names change, structure and ids never do, dry run writes nothing', () => {
  const def = { trigger: { type: 'form_submitted', filters: { form_id: '12' } }, steps: [
    { id: 'a', type: 'add_note', config: { body: 'Call Acme Roofing about Acme' }, name: 'Acme note' },
    { id: 'b', type: 'if_else', config: { field: 'tag', op: 'has', value: 'acme', then: 'a', else: 'end' } },
    { id: 'c', type: 'draft_sms', config: { body: 'Hi from Central' } },
  ] };
  const dry = T.findReplace(def, 'acme', 'Zenith', { dry: true });
  assert.equal(dry.total, 4);
  assert.equal(dry.definition, def, 'dry run hands back the original');
  assert.equal(def.steps[0].config.body, 'Call Acme Roofing about Acme');
  const r = T.findReplace(def, 'acme', 'Zenith');
  assert.equal(r.definition.steps[0].config.body, 'Call Zenith Roofing about Zenith');
  assert.equal(r.definition.steps[0].name, 'Zenith note');
  assert.equal(r.definition.steps[1].config.value, 'Zenith');
  assert.equal(r.definition.steps[1].config.then, 'a', 'pointers are structure');
  assert.equal(r.definition.steps[2].config.body, 'Hi from Central');
  assert.equal(def.steps[0].config.body, 'Call Acme Roofing about Acme', 'the input is not mutated');
  const cs = T.findReplace(def, 'acme', 'Z', { caseSensitive: true });
  assert.equal(cs.total, 1, 'case sensitive only the tag value');
  const only = T.findReplace(def, 'central', 'Main', { stepIds: ['c'] });
  assert.equal(only.definition.steps[2].config.body, 'Hi from Main');
  assert.equal(T.findReplace(def, 'form', 'x').matches.length, 0, 'trigger filters are searched only when no steps are chosen');
  assert.throws(() => T.findReplace(def, '', 'x'), /Find/);
});
