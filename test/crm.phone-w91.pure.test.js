// test/crm.phone-w91.pure.test.js: W9.1 (GHL parity phone messaging and calls), no database. Readable SMS errors (D-A2-056) and working
// hours for inbound calls (D-A2-016): the rules, the validation, the fail-open path, and that every flag defaults off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { SMS_ERRORS, readableSmsError } from '../src/crm/phone/sms-errors.js';
import * as H from '../src/crm/phone/call-hours.js';

test('every W9.1 flag defaults off', () => {
  for (const k of ['smsErrorText', 'smsAnalytics', 'smsRestrictionLog', 'callHours']) assert.equal(config.crm[k], false, k);
});

test('readable SMS error: a known code gets its cause and fix, with the code kept; an unknown code gets nothing', () => {
  const text = readableSmsError('failed', '30003');
  assert.match(text, /^Carrier failed \(error 30003\): The phone is switched off or otherwise unavailable/);
  assert.doesNotMatch(text, /resend/i, 'no invented fix');
  assert.ok(text.length <= 255, 'fits the delivery_error column');
  assert.equal(readableSmsError('failed', '99999'), null, 'unknown codes keep the raw text');
  assert.equal(readableSmsError('failed', ''), null);
  assert.equal(readableSmsError('failed', '3000 3'), readableSmsError('failed', '30003'), 'non-digits are stripped');
  for (const [code, info] of Object.entries(SMS_ERRORS)) assert.ok(info.cause, `code ${code} has a cause`);
  assert.equal(readableSmsError('failed', '30034'), null, 'unchecked codes keep the raw carrier text');
  assert.equal(readableSmsError('failed', '30008'), 'Carrier failed (error 30008): The carrier gave an unknown error.', 'no fix means no trailing space');
});

test('call hours: inside the window is open; outside is closed; a weekend day is closed when it is not a listed day', () => {
  const s = { enabled: 1, tz: 'America/New_York', open: '09:00', close: '17:00', days: '1,2,3,4,5', holidays: '' };
  assert.equal(H.isOpen(s, new Date('2026-11-16T15:00:00Z')).open, true, 'Monday 10:00 local');
  assert.equal(H.isOpen(s, new Date('2026-11-16T03:00:00Z')).open, false, 'Sunday night local');
  assert.equal(H.isOpen(s, new Date('2026-11-14T15:00:00Z')).open, false, 'Saturday 10:00 local');
  assert.equal(H.isOpen(s, new Date('2026-11-16T22:00:00Z')).open, false, 'Monday after close');
});

test('call hours: a listed holiday is closed all day, and hours off always routes normally', () => {
  const s = { enabled: 1, tz: 'America/New_York', open: '00:00', close: '23:59', days: '1,2,3,4,5,6,7', holidays: '2026-12-25' };
  assert.equal(H.isOpen(s, new Date('2026-12-25T15:00:00Z')).open, false);
  assert.equal(H.isOpen(s, new Date('2026-12-26T15:00:00Z')).open, true);
  assert.equal(H.isOpen({ ...s, enabled: 0 }, new Date('2026-12-25T15:00:00Z')).open, true, 'off means open');
});

test('call hours: overnight hours (close before open) are open late and early on the window days', () => {
  const s = { enabled: 1, tz: 'America/New_York', open: '22:00', close: '02:00', days: '5', holidays: '' };
  assert.equal(H.isOpen(s, new Date('2026-11-21T04:30:00Z')).open, true, 'Friday 23:30 local');
  assert.equal(H.isOpen(s, new Date('2026-11-21T06:30:00Z')).open, true, 'Saturday 01:30 local is still Friday\'s window');
  assert.equal(H.isOpen(s, new Date('2026-11-21T08:00:00Z')).open, false, 'Saturday 03:00 local is after the window closed');
  assert.equal(H.isOpen(s, new Date('2026-11-22T04:30:00Z')).open, false, 'Saturday 23:30 local: no window that day');
});

test('call hours FAIL OPEN: a bad zone or a bad schedule reads as open, so the call is never dropped', () => {
  assert.equal(H.isOpen({ enabled: 1, tz: 'Not/AZone', open: '09:00', close: '17:00', days: '1' }, new Date()).open, true);
  assert.equal(H.isOpen(null, new Date()).open, true);
  assert.equal(H.isOpen({ enabled: 1, tz: 'America/New_York', open: 'x', close: '17:00', days: '1' }, new Date()).open, true);
});

test('call hours validation: times, zone, days, holidays, after-hours action and message', () => {
  const base = { enabled: 1, tz: 'America/New_York', open: '09:00', close: '17:00', days: ['1', '5'] };
  assert.equal(H.cleanSchedule(base).value.days, '1,5');
  assert.match(H.cleanSchedule({ ...base, tz: 'Nope/x' }).error, /time zone/);
  assert.match(H.cleanSchedule({ ...base, open: '9am' }).error, /HH:MM/);
  assert.match(H.cleanSchedule({ ...base, days: [] }).error, /open day/);
  assert.match(H.cleanSchedule({ ...base, holidays: '2026-02-30' }).error, /YYYY-MM-DD/);
  assert.match(H.cleanSchedule({ ...base, after_action: 'forward' }).error, /After-hours action/);
  assert.match(H.cleanSchedule({ ...base, after_action: 'message', after_message: '' }).error, /Write the message/);
  const msg = H.cleanSchedule({ ...base, after_action: 'message', after_message: 'We open at 9.\r\nCall back then.' }).value;
  assert.equal(msg.after_message, 'We open at 9. Call back then.', 'line breaks are flattened');
  assert.equal(H.cleanSchedule({ enabled: 0, tz: 'America/New_York', open: '09:00', close: '17:00', days: '' }).value.enabled, 0, 'off may have no days');
});
