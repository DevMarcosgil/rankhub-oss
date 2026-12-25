// test/crm.workflow-waits.pure.test.js — no database. Wait modes (migration 247): scheduling in the workspace time
// zone across daylight-saving changes, the definition checks (shape at save, completeness at publish), and the
// canvas-editor fields of a step (next, disabled, name) through the same validateDefinition the form uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const W = await import('../src/crm/workflow-waits.js');
const wf = await import('../src/crm/workflows.js');
const { MEMBERSHIP_ACTIONS } = await import('../src/memberships/workflow.js'); // lane 10: these six run from runMembershipAction, not from a case

const NY = 'America/New_York';
const iso = (ms) => new Date(ms).toISOString();

test('zonedWallToUtc: ordinary time, the spring gap and the autumn repeat', () => {
  assert.equal(iso(W.zonedWallToUtc(2026, 1, 15, 9, 0, NY)), '2026-01-15T14:00:00.000Z'); // EST, UTC-5
  assert.equal(iso(W.zonedWallToUtc(2026, 7, 15, 9, 0, NY)), '2026-07-15T13:00:00.000Z'); // EDT, UTC-4
  // 2026-03-08 02:30 does not exist in New York (clocks jump 02:00 -> 03:00): it lands after the gap.
  assert.equal(iso(W.zonedWallToUtc(2026, 3, 8, 2, 30, NY)), '2026-03-08T07:30:00.000Z'); // = 03:30 EDT
  // 2026-11-01 01:30 happens twice; the first one (EDT) wins.
  assert.equal(iso(W.zonedWallToUtc(2026, 11, 1, 1, 30, NY)), '2026-11-01T05:30:00.000Z');
  // The zone is the argument: the same wall clock in Los Angeles is three hours later.
  assert.equal(iso(W.zonedWallToUtc(2026, 1, 15, 9, 0, 'America/Los_Angeles')), '2026-01-15T17:00:00.000Z');
});

test('until a date: "1 day before at 09:00" keeps 09:00 on the wall clock across the spring change', () => {
  // Appointment Mon 2026-03-09 10:00 EDT. One day before = Sun 2026-03-08 (the 23-hour day) at 09:00 EDT.
  const appt = W.zonedWallToUtc(2026, 3, 9, 10, 0, NY);
  const at = W.untilDateTarget({ offset_amount: '1', offset_unit: 'days', offset_dir: 'before', at_time: '09:00' }, { ms: appt }, NY);
  assert.equal(iso(at), '2026-03-08T13:00:00.000Z'); // 09:00 EDT
  assert.deepEqual(W.wallOf(at, NY), { y: 2026, mo: 3, d: 8, h: 9, mi: 0, s: 0 });
  // Two days before the same appointment is Saturday 09:00 EST: a different UTC hour, the same wall clock.
  const two = W.untilDateTarget({ offset_amount: '2', offset_unit: 'days', offset_dir: 'before', at_time: '09:00' }, { ms: appt }, NY);
  assert.equal(iso(two), '2026-03-07T14:00:00.000Z');
  assert.equal(W.wallOf(two, NY).h, 9);
  // 24 elapsed hours are NOT one calendar day across the change.
  const sun = W.zonedWallToUtc(2026, 3, 8, 10, 0, NY); // Sunday 10:00 EDT, after the clocks moved
  const hours = W.untilDateTarget({ offset_amount: '24', offset_unit: 'hours', offset_dir: 'before' }, { ms: sun }, NY);
  assert.equal(sun - hours, 24 * 3600000);
  assert.equal(W.wallOf(hours, NY).h, 9, '24 elapsed hours before Sunday 10:00 EDT is Saturday 09:00 EST, not 10:00');
  const day = W.untilDateTarget({ offset_amount: '1', offset_unit: 'days', offset_dir: 'before' }, { ms: sun }, NY);
  assert.equal(W.wallOf(day, NY).h, 10, 'one calendar day before keeps the clock time');
  assert.equal(sun - day, 23 * 3600000);
});

test('until a date: autumn change, a bare date (due date) defaults to 09:00 local, offsets after', () => {
  // Due date Sunday 2026-11-01 (25-hour day). 0 offset = 09:00 local that day: EST by then.
  const due = W.untilDateTarget({}, { date: '2026-11-01' }, NY);
  assert.equal(iso(due), '2026-11-01T14:00:00.000Z'); // 09:00 EST
  // Three days AFTER a due date of Oct 30 at 10:30 = Nov 2 10:30 EST.
  const after = W.untilDateTarget({ offset_amount: '3', offset_unit: 'days', offset_dir: 'after', at_time: '10:30' }, { date: '2026-10-30' }, NY);
  assert.equal(iso(after), '2026-11-02T15:30:00.000Z');
  // A date custom field in another zone resumes at that zone's morning.
  assert.equal(iso(W.untilDateTarget({}, { date: '2026-07-04' }, 'America/Los_Angeles')), '2026-07-04T16:00:00.000Z');
  // Month and year rollover are calendar arithmetic.
  assert.equal(W.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(W.addDays('2028-03-01', -1), '2028-02-29');
  assert.equal(iso(W.untilDateTarget({ offset_amount: '1', offset_dir: 'after' }, { date: '2026-12-31' }, NY)), '2027-01-01T14:00:00.000Z');
});

test('until a date: zero offset on an instant is that instant; minutes and hours are exact', () => {
  const appt = Date.UTC(2026, 5, 1, 15, 17, 42);
  assert.equal(W.untilDateTarget({}, { ms: appt }, NY), appt);
  assert.equal(W.untilDateTarget({ offset_amount: '90', offset_unit: 'minutes', offset_dir: 'before' }, { ms: appt }, NY), appt - 90 * 60000);
  assert.equal(W.untilDateTarget({ offset_amount: '2', offset_unit: 'hours', offset_dir: 'after' }, { ms: appt }, NY), appt + 2 * 3600000);
});

test('timeouts and durations', () => {
  assert.equal(W.timeoutMs({ timeout_amount: '3', timeout_unit: 'days' }), 3 * 86400000);
  assert.equal(W.timeoutMs({ timeout_amount: '30', timeout_unit: 'minutes' }), 30 * 60000);
  assert.equal(W.timeoutMs({ timeout_amount: '2' }), 2 * 3600000, 'hours by default');
  assert.equal(W.durationMs({ amount: '2', unit: 'hours' }), 7200000);
  assert.equal(W.durationMs({ amount: '5' }), 300000, 'minutes by default, as before');
});

test('week and month waits keep the workspace wall time and clamp the end of a short month', () => {
  const start = Date.parse('2028-01-31T14:30:00Z');
  const month = { amount: '1', unit: 'months' };
  assert.equal(W.waitShapeError(month), null);
  assert.equal(start + W.durationMs(month, start, NY), Date.parse('2028-02-29T14:30:00Z'));
  const march = { mode: 'until_date', date_field: 'custom.due', offset_amount: '1', offset_unit: 'months', offset_dir: 'before', at_time: '09:30' };
  assert.equal(W.waitShapeError(march), null);
  assert.equal(W.untilDateTarget(march, { date: '2028-03-31' }, NY), Date.parse('2028-02-29T14:30:00Z'));
  const dst = Date.parse('2026-03-04T14:30:00Z');
  assert.equal(dst + W.durationMs({ amount: '1', unit: 'weeks' }, dst, NY), Date.parse('2026-03-11T13:30:00Z'));
});

test('shape checks refuse bad wait settings; a plain wait is unchanged', () => {
  assert.equal(W.waitShapeError({ amount: '5', unit: 'minutes' }), null);
  assert.match(W.waitShapeError({ unit: 'days' }), /whole number/);
  assert.match(W.waitShapeError({ amount: '0', unit: 'days' }), /whole number/);
  assert.match(W.waitShapeError({ amount: '5', unit: 'fortnights' }), /Wait unit/);
  assert.match(W.waitShapeError({ mode: 'sometime' }), /Wait mode/);
  assert.match(W.waitShapeError({ mode: 'until_date', date_field: 'contact.birthday' }), /choose a date the CRM holds/);
  assert.match(W.waitShapeError({ mode: 'until_date', date_field: 'appointment.start', offset_amount: '-1' }), /offset must be a whole number/);
  assert.match(W.waitShapeError({ mode: 'until_date', date_field: 'appointment.start', at_time: '25:00' }), /HH:MM/);
  assert.match(W.waitShapeError({ mode: 'until_date', date_field: 'appointment.start', offset_amount: '2', offset_unit: 'hours', at_time: '09:00' }), /offset in days/);
  assert.match(W.waitShapeError({ mode: 'until_date', date_field: 'appointment.start', offset_amount: '5000' }), /at most 1095 days/);
  assert.equal(W.waitShapeError({ mode: 'until_date', date_field: 'custom.renewal_date', offset_amount: '30', offset_dir: 'before', at_time: '08:30', if_past: 'end' }), null);
  assert.match(W.waitShapeError({ mode: 'until_event', event: 'contact_deleted', timeout_amount: '1' }), /not one the system records/);
  assert.match(W.waitShapeError({ mode: 'until_reply', timeout_amount: '0' }), /timeout must be a whole number/);
  assert.match(W.waitShapeError({ mode: 'until_reply', timeout_amount: '2000', timeout_unit: 'days' }), /at most one year/);
  assert.equal(W.waitShapeError({ mode: 'until_reply', timeout_amount: '3', timeout_unit: 'days' }), null);
  assert.equal(W.waitShapeError({ mode: 'until_event', event: 'proposal.signed' }), null, 'a draft may leave the timeout for publish');
});

test('completeness: publishing needs the date, the event and a timeout', () => {
  assert.deepEqual(W.waitIncomplete({ amount: '1' }), []);
  assert.deepEqual(W.waitIncomplete({ mode: 'until_date' }), ['Date is empty']);
  assert.equal(W.waitIncomplete({ mode: 'until_reply' }).length, 1);
  assert.equal(W.waitIncomplete({ mode: 'until_event' }).length, 2);
  assert.deepEqual(W.waitIncomplete({ mode: 'until_event', event: 'email_opened', timeout_amount: '2' }), []);
});

test('validateDefinition keeps the editor fields and refuses a bad wait or a missing target', () => {
  const ok = wf.validateDefinition({ trigger: { type: 'manual' }, steps: [
    { id: 'a', type: 'add_contact_tag', config: { tag: 'x' }, next: 'w', name: '  Tag them  ' },
    { id: 'w', type: 'wait', config: { mode: 'until_reply', timeout_amount: '2', timeout_unit: 'days', timeout_to: 'z', bogus: 'dropped' }, next: 'end' },
    { id: 'z', type: 'add_note', config: { body: 'no reply' }, disabled: true },
  ] });
  assert.equal(ok.steps[0].next, 'w');
  assert.equal(ok.steps[0].name, 'Tag them');
  assert.equal(ok.steps[1].next, 'end');
  assert.equal(ok.steps[1].config.bogus, undefined);
  assert.equal(ok.steps[2].disabled, true);
  assert.equal('disabled' in ok.steps[0], false, 'only turned-off steps carry the flag');
  const bad = (steps, re) => assert.throws(() => wf.validateDefinition({ trigger: { type: 'manual' }, steps }), (e) => re.test(e.message) && e.statusCode === 400);
  bad([{ id: 'a', type: 'add_contact_tag', config: { tag: 'x' }, next: 'nope' }], /missing step nope/);
  bad([{ id: 'w', type: 'wait', config: { mode: 'until_reply', timeout_amount: '1', timeout_to: 'nope' } }], /missing step nope/);
  bad([{ id: 'w', type: 'wait', config: { mode: 'until_date', date_field: 'what.ever' } }], /choose a date/);
  bad([{ id: 'w', type: 'wait', config: { mode: 'duration', amount: '1', unit: 'days', timeout_to: 'end' } }], /timeout path/);
  bad([{ id: 'w', type: 'wait', config: { amount: 'abc' } }], /whole number/);
});

test('publish-time checks cover the new wait fields and skip a turned-off step', () => {
  const errs = wf.stepConfigErrors({ steps: [
    { id: 'w1', type: 'wait', config: { mode: 'until_date' } },
    { id: 'w2', type: 'wait', config: { mode: 'until_event' } },
    { id: 'w3', type: 'wait', config: { mode: 'until_reply', timeout_amount: '1' } },
    { id: 'off', type: 'add_contact_tag', config: {}, disabled: true },
  ] });
  assert.equal(errs.length, 3, errs.join(' | '));
  assert.ok(errs.some((e) => /Step 1 .*Date is empty/.test(e)));
  assert.ok(errs.some((e) => /Step 2 .*Event is empty/.test(e)));
  assert.ok(errs.some((e) => /Step 2 .*Timeout is empty/.test(e)));
  assert.ok(!errs.some((e) => /Step 4/.test(e)), 'a disabled step does not block publishing');
});

test('the picker offers only what the engine can run, and badges what is flag-gated', () => {
  const cat = wf.builderCatalogue();
  assert.ok(cat.actions.length > 30);
  assert.ok(!cat.actions.some((a) => a.status === 'planned'), 'planned actions are never offered');
  const src = fs.readFileSync(new URL('../src/crm/workflows.js', import.meta.url), 'utf8') + fs.readFileSync(new URL('../src/crm/phone/steps.js', import.meta.url), 'utf8'); // lane 16: phone steps run from src/crm/phone/steps.js
  const cases = new Set([...src.matchAll(/case '([a-z_0-9]+)'/g)].map((m) => m[1]));
  for (const k of MEMBERSHIP_ACTIONS) cases.add(k);
  for (const a of cat.actions.filter((x) => x.status === 'live')) assert.ok(cases.has(a.key), `live action ${a.key} has an executor`);
  for (const a of cat.actions.filter((x) => x.status === 'blocked')) assert.ok(a.flag, `blocked action ${a.key} names its flag`);
  assert.ok(cat.actions.some((a) => a.key === 'end'));
  assert.ok(cat.triggers.length >= 22 && cat.triggers.every((t) => t.key && t.label));
  // The engine refuses to save what the picker would never offer.
  const planned = wf.catalogue().actions.find((a) => a.status === 'planned'); // whichever action is still only catalogued (wave 2 made many live)
  if (planned) assert.throws(() => wf.validateDefinition({ trigger: { type: 'manual' }, steps: [{ id: 'a', type: planned.key, config: {} }] }), /not available yet/); // wave 2 made every catalogued action live or blocked, so there may be none left
  assert.throws(() => wf.validateDefinition({ trigger: { type: 'nonsense' }, steps: [] }), /not available yet/);
});

import fs from 'node:fs';

test('scriptJson: nothing a user typed can close or open a script tag', () => {
  const evil = { name: '</script><script>alert(1)</script>', amp: 'a&b', ls: `x${String.fromCharCode(0x2028)}y` };
  const out = wf.scriptJson(evil);
  assert.ok(!/[<>&]/.test(out), out);
  assert.ok(!out.includes(String.fromCharCode(0x2028)));
  assert.deepEqual(JSON.parse(out), evil, 'and it parses back to the same value');
});
