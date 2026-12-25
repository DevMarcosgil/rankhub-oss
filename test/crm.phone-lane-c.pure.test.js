// test/crm.phone-lane-c.pure.test.js: GHL parity lane C (phone calls, messaging, call reporting), no database. The pure rules of each
// lane C feature, and that every lane C flag defaults off. Numbers are 555 fixtures or public area codes; no call or text leaves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { recordingMedia, withMedia, boxFor } from '../src/crm/phone/recordings.js';
import { describeMatch, keywordTable, NO_KEYWORD } from '../src/crm/phone/visit-keyword.js';
import { chooseFrom } from '../src/crm/phone/from-number.js';
import { qualityLevel, parseStages, rampLimit, pctOf } from '../src/crm/phone/sms-quality.js';
import { repeatExceeded, cleanRule } from '../src/crm/phone/spam-safe.js';
import { nanpCountry, NANP_AREA_CODES, NANP_NAMES } from '../src/crm/phone/nanp.js';
import { countriesOf, countryOptions, CALLING_CODES } from '../src/crm/phone/w92.js';
import { errorCodeOf, groupByCode, dayBars } from '../src/crm/phone/messaging-report.js';
import { toolVisible, MCP_TOOLS } from '../src/api/mcp-tools.js';

const FLAGS = ['callRecordingPlayer', 'voicemailBoxes', 'callVisitKeyword', 'dialerOutcomes', 'simCallLog', 'smsQuality', 'smsRamp', 'smsFromNumber', 'smsAnalyticsV2', 'spamSafeList', 'phoneNanpSplit', 'phoneMcpRead', 'ringUserPhone'];
const AC = 'AC' + 'a'.repeat(32);
const RE = 'RE' + 'b'.repeat(32);

test('every lane C flag defaults off', () => {
  for (const k of FLAGS) assert.equal(config.crm[k], false, k);
});

test('GHL-046 recording address: only a Twilio recording gets a player, always as https mp3; anything else gets none', () => {
  const base = `https://api.twilio.com/2010-04-01/Accounts/${AC}/Recordings/${RE}`;
  assert.deepEqual(recordingMedia(base), { src: `${base}.mp3`, download: `${base}.mp3` });
  assert.deepEqual(recordingMedia(`${base}.json`), { src: `${base}.mp3`, download: `${base}.mp3` }, 'a stored extension is replaced');
  for (const bad of ['', 'http://api.twilio.com/2010-04-01/Accounts/' + AC + '/Recordings/' + RE, `https://evil.example/2010-04-01/Accounts/${AC}/Recordings/${RE}`,
    `${base}?x=1`, `${base}"><script>`, `https://api.twilio.com/2010-04-01/Accounts/${AC}/Calls/${RE}`, 'javascript:alert(1)']) {
    assert.equal(recordingMedia(bad), null, bad);
  }
  const rows = withMedia([{ id: 1, recording_url: base }, { id: 2, recording_url: '' }]);
  assert.ok(rows[0].media);
  assert.equal(rows[1].media, undefined);
});

test('GHL-758 voicemail box: a member always gets their own box; a manager may open the company box or a user box', () => {
  assert.deepEqual(boxFor('company', { manager: false, userId: 7 }), { kind: 'user', userId: 7 });
  assert.deepEqual(boxFor('12', { manager: false, userId: 7 }), { kind: 'user', userId: 7 });
  assert.deepEqual(boxFor('company', { manager: true, userId: 7 }), { kind: 'company' });
  assert.deepEqual(boxFor('12', { manager: true, userId: 7 }), { kind: 'user', userId: 12 });
  assert.deepEqual(boxFor('x;drop', { manager: true, userId: 7 }), { kind: 'user', userId: 7 });
});

test('GHL-751 visit keyword: one visitor is a match, more than one is a shared best guess; the table counts per keyword', () => {
  assert.equal(describeMatch(null, 0), null);
  const one = describeMatch({ keyword: 'roof repair', source: 'google', page: '/roof' }, 1);
  assert.deepEqual(one, { keyword: 'roof repair', source: 'google', page: '/roof', visitors: 1, shared: false });
  const shared = describeMatch({ keyword: '', source: '', page: '' }, 3);
  assert.equal(shared.keyword, NO_KEYWORD);
  assert.equal(shared.shared, true);
  const table = keywordTable([one, one, shared, null]);
  assert.deepEqual(table, [{ keyword: 'roof repair', calls: 2, shared: 0 }, { keyword: NO_KEYWORD, calls: 1, shared: 1 }]);
});

test('D-A2-015 sender choice: the picked number, then the thread number, then the sender\'s own number; never an inactive or texting-less one', () => {
  const numbers = [
    { id: 1, status: 'active', capabilities: 'sms,voice', assigned_user_id: null },
    { id: 2, status: 'active', capabilities: 'sms', assigned_user_id: 9 },
    { id: 3, status: 'active', capabilities: 'voice', assigned_user_id: 9 },
    { id: 4, status: 'released', capabilities: 'sms', assigned_user_id: 9 },
  ];
  assert.deepEqual(chooseFrom({ numbers, draftFromId: 1, stickyFromId: 2, userId: 9 }), { number: numbers[0], why: 'chosen' });
  assert.deepEqual(chooseFrom({ numbers, draftFromId: 3, stickyFromId: 1, userId: 9 }), { number: numbers[0], why: 'conversation' }, 'a voice-only pick is ignored');
  assert.deepEqual(chooseFrom({ numbers, draftFromId: 4, stickyFromId: null, userId: 9 }), { number: numbers[1], why: 'assigned' }, 'a released pick is ignored');
  assert.equal(chooseFrom({ numbers, userId: 5 }), null, 'nothing fits: the old local-presence pick applies');
  assert.equal(chooseFrom({ numbers: [], draftFromId: 1 }), null);
});

test('D-A2-011 quality level: blank levels are off; too few texts never warn; pause beats warn; rates are percent of texts attempted', () => {
  const none = { warn_failed_pct: null, pause_failed_pct: null, warn_optout_pct: null, pause_optout_pct: null, min_attempts: null };
  assert.equal(qualityLevel({ attempted: 100, failed: 90, opt_outs: 90 }, none).level, 'off', 'no level set: no warning, however bad');
  const s = { ...none, warn_failed_pct: 5, pause_failed_pct: 20, warn_optout_pct: 2, min_attempts: 10 };
  assert.equal(qualityLevel({ attempted: 9, failed: 9, opt_outs: 0 }, s).level, 'low_volume');
  const ok = qualityLevel({ attempted: 100, failed: 4, opt_outs: 1 }, s);
  assert.equal(ok.level, 'ok'); assert.equal(ok.failed_rate, 4); assert.equal(ok.opt_out_rate, 1);
  const warn = qualityLevel({ attempted: 100, failed: 5, opt_outs: 0 }, s);
  assert.equal(warn.level, 'warn'); assert.match(warn.reasons[0], /failed texts 5% \(warning level 5%\)/);
  const pause = qualityLevel({ attempted: 100, failed: 25, opt_outs: 3 }, s);
  assert.equal(pause.level, 'pause');
  assert.match(pause.reasons.join(' '), /pause level 20%/);
  assert.match(pause.reasons.join(' '), /STOP replies 3% \(warning level 2%\)/);
  assert.equal(pctOf('', 'x'), null);
  assert.equal(pctOf('2.345', 'x'), 2.35);
  assert.throws(() => pctOf('101', 'x'), (e) => e.statusCode === 400);
  assert.throws(() => pctOf('abc', 'x'), (e) => e.statusCode === 400);
});

test('D-A2-053 ramp: owner-typed daily limits, one per day from the start date, then no ramp limit', () => {
  assert.deepEqual(parseStages(''), []);
  assert.deepEqual(parseStages('50, 100;200 400'), [50, 100, 200, 400]);
  assert.throws(() => parseStages('50, 0'), (e) => e.statusCode === 400);
  assert.throws(() => parseStages('50, 1.5'), (e) => e.statusCode === 400);
  assert.throws(() => parseStages(Array(61).fill('5').join(',')), (e) => e.statusCode === 400);
  const st = [50, 100, 200];
  assert.equal(rampLimit([], '2026-11-01', '2026-11-13'), null);
  assert.equal(rampLimit(st, null, '2026-11-13'), null);
  assert.deepEqual(rampLimit(st, '2026-11-13', '2026-11-13'), { day: 1, limit: 50, done: false });
  assert.deepEqual(rampLimit(st, '2026-11-11', '2026-11-13'), { day: 3, limit: 200, done: false });
  assert.deepEqual(rampLimit(st, '2026-11-10', '2026-11-13'), { day: 4, limit: null, done: true });
  assert.equal(rampLimit(st, '2026-11-20', '2026-11-13').limit, 50, 'a future start already holds to day 1');
});

test('D-A2-018 repeat-caller rule: both blank is no rule; otherwise 2-100 calls in 1-1440 minutes; the call after the count is blocked', () => {
  assert.deepEqual(cleanRule({}), { max_calls: null, window_minutes: null });
  assert.deepEqual(cleanRule({ max_calls: '3', window_minutes: '10' }), { max_calls: 3, window_minutes: 10 });
  for (const bad of [{ max_calls: '1', window_minutes: '10' }, { max_calls: '3', window_minutes: '' }, { max_calls: '', window_minutes: '5' }, { max_calls: '3', window_minutes: '2000' }]) {
    assert.throws(() => cleanRule(bad), (e) => e.statusCode === 400, JSON.stringify(bad));
  }
  const rule = { max_calls: 3, window_minutes: 10 };
  assert.equal(repeatExceeded(2, rule), false);
  assert.equal(repeatExceeded(3, rule), true);
  assert.equal(repeatExceeded(50, { max_calls: null, window_minutes: null }), false);
});

test('D-A2-068 Caribbean +1: the area-code table names the country; US territories and US/Canada numbers are not split', () => {
  assert.equal(nanpCountry('+18765550123'), 'JM');
  assert.equal(nanpCountry('+16585550123'), 'JM');
  assert.equal(nanpCountry('+18095550123'), 'DO');
  assert.equal(nanpCountry('+18295550123'), 'DO');
  assert.equal(nanpCountry('+14415550123'), 'BM');
  assert.equal(nanpCountry('+17875550123'), null, 'Puerto Rico stays US');
  assert.equal(nanpCountry('+13405550123'), null, 'US Virgin Islands stay US');
  assert.equal(nanpCountry('+15025550123'), null);
  assert.equal(nanpCountry('+4420555012'), null);
  for (const iso of Object.keys(NANP_AREA_CODES)) assert.ok(NANP_NAMES[iso], iso);
  const was = config.crm.phoneNanpSplit;
  try {
    config.crm.phoneNanpSplit = false;
    assert.deepEqual(countriesOf('+18765550123'), ['US', 'CA'], 'flag off: as W9.2');
    assert.deepEqual(countryOptions().map((o) => o.iso2), Object.keys(CALLING_CODES), 'flag off: the W9.2 options exactly');
    config.crm.phoneNanpSplit = true;
    assert.deepEqual(countriesOf('+18765550123'), ['JM']);
    assert.deepEqual(countriesOf('+15025550123'), ['US', 'CA']);
    assert.ok(countryOptions().some((o) => o.iso2 === 'JM' && /Jamaica/.test(o.name)));
  } finally { config.crm.phoneNanpSplit = was; }
});

test('D-A2-055 error codes: read from the stored failure text, grouped with the known cause; day bars are shares of the busiest day', () => {
  assert.equal(errorCodeOf('Carrier failed (error 30003): The phone is switched off'), '30003');
  assert.equal(errorCodeOf('Carrier undelivered'), '');
  const g = groupByCode([{ reason: 'Carrier failed (error 30003)', n: 2 }, { reason: 'Carrier failed (error 30003): The phone is switched off or otherwise unavailable.', n: 1 }, { reason: 'Send failed', n: 4 }]);
  assert.deepEqual(g.map((x) => [x.code, x.count]), [['', 4], ['30003', 3]]);
  assert.match(g.find((x) => x.code === '30003').cause, /switched off/);
  const bars = dayBars([{ day: 'a', attempted: 10, failed: 5 }, { day: 'b', attempted: 5, failed: 0 }]);
  assert.deepEqual(bars.map((b) => [b.attempted_pct, b.failed_pct]), [[100, 50], [50, 0]]);
  assert.deepEqual(dayBars([]), []);
});

test('MCP: phone_messaging and phone_call_hours exist, and are listed only with CRM_PHONE_MCP_READ and the flag of what they read', () => {
  assert.ok(MCP_TOOLS.some((t) => t.name === 'phone_messaging'));
  assert.ok(MCP_TOOLS.some((t) => t.name === 'phone_call_hours'));
  const flags = (on) => (k) => on.includes(k);
  assert.equal(toolVisible('phone_messaging', flags([])), false);
  assert.equal(toolVisible('phone_messaging', flags(['smsAnalytics'])), false, 'the feature alone does not list the tool');
  assert.equal(toolVisible('phone_messaging', flags(['phoneMcpRead'])), false, 'the MCP flag alone does not list it');
  assert.equal(toolVisible('phone_messaging', flags(['phoneMcpRead', 'smsRestrictionLog'])), true);
  assert.equal(toolVisible('phone_call_hours', flags(['phoneMcpRead'])), false);
  assert.equal(toolVisible('phone_call_hours', flags(['phoneMcpRead', 'callHours'])), true);
  assert.equal(toolVisible('phone_report', flags(['callReportV2'])), true, 'W9.2 tools are unchanged');
});
