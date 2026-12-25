// test/field.requests-laneb.pure.test.js: GHL parity lane B, the rules of job requests (D-A2-135), the request page (D-A2-048) and
// visit arrival windows and statuses (D-A2-136). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../src/field/request-rules.js';
import * as V from '../src/field/visit-rules.js';

const refuses = (fn, re) => assert.throws(fn, (e) => e.crm === true && e.statusCode === 400 && re.test(e.message));

test('a request needs a name and an email or a phone; values are trimmed and single-line', () => {
  const r = R.cleanRequest({ name: '  Ann\tTester ', phone: '(859) 555-0100', address: ' 1 Test Ln\n Richmond ', details: 'Leak over\r\nthe porch' });
  assert.equal(r.name, 'Ann Tester');
  assert.equal(r.address, '1 Test Ln Richmond');
  assert.equal(r.details, 'Leak over\nthe porch', 'details keep their line breaks');
  refuses(() => R.cleanRequest({ phone: '8595550100' }), /Name is required/);
  refuses(() => R.cleanRequest({ name: 'Ann' }), /email or a phone/);
  refuses(() => R.cleanRequest({ name: 'Ann', email: 'not-an-email' }), /valid email/);
  refuses(() => R.cleanRequest({ name: 'Ann', phone: '12' }), /7 digits/);
  refuses(() => R.cleanRequest({ name: 'x'.repeat(161), email: 'a@example.com' }), /160/);
  assert.equal(R.cleanRequest({ name: 'Ann', email: 'ANN@Example.com' }).email, 'ann@example.com');
});

test('a page request keeps only the sections the page asks and must pick a listed service', () => {
  const opts = { fromPage: true, services: ['Roof inspection', 'Gutter repair'], sections: ['service', 'details'] };
  const r = R.cleanRequest({ name: 'Bo', email: 'bo@example.com', service: 'Gutter repair', address: '9 Hidden Rd', preferred_times: 'mornings', details: 'Sagging gutter' }, opts);
  assert.equal(r.service, 'Gutter repair');
  assert.equal(r.address, '', 'a section the page does not show is not stored');
  assert.equal(r.preferred_times, '');
  refuses(() => R.cleanRequest({ name: 'Bo', email: 'bo@example.com', service: 'Free roof' }, opts), /listed services/);
  refuses(() => R.cleanRequest({ name: 'Bo', email: 'bo@example.com' }, opts), /Choose a service/);
  const typed = R.cleanRequest({ name: 'Bo', email: 'bo@example.com', service: 'Anything' }, { fromPage: true, services: [], sections: ['service'] });
  assert.equal(typed.service, 'Anything', 'with no list the visitor types the service');
});

test('archive reasons: one per line, no repeats, at least one, at most 20; archiving needs a listed reason', () => {
  assert.deepEqual(R.cleanReasons('Duplicate\n duplicate \n\nToo far'), ['Duplicate', 'Too far']);
  refuses(() => R.cleanReasons('\n \n'), /at least one/);
  refuses(() => R.cleanReasons(Array.from({ length: 21 }, (_, i) => `Reason ${i}`).join('\n')), /up to 20/);
  assert.deepEqual(R.cleanArchive({ reason: 'Too far', note: ' called twice ' }, ['Too far']), { reason: 'Too far', note: 'called twice' });
  refuses(() => R.cleanArchive({ reason: 'Made up' }, ['Too far']), /one of the archive reasons/);
  refuses(() => R.cleanArchive({}, ['Too far']), /Choose why/);
});

test('page settings: accent is a checked hex colour, sections follow the ticked boxes and their order, the rest keeps what is saved', () => {
  const p = R.cleanPage({ heading: 'Book a roof inspection', accent: '#1F6FEB', services: 'Roof inspection\nRoof inspection\nGutter repair', section_address: ['0', '1'], order_address: '2', section_details: ['0', '1'], order_details: '1', section_service: '0', section_times: '0' });
  assert.equal(p.heading, 'Book a roof inspection');
  assert.equal(p.accent, '#1f6feb');
  assert.deepEqual(p.services, ['Roof inspection', 'Gutter repair']);
  assert.deepEqual(p.sections, ['details', 'address']);
  assert.equal(p.button_text, R.DEFAULT_PAGE.button_text, 'a field left out keeps the saved value');
  refuses(() => R.cleanPage({ accent: 'red;}body{display:none' }), /hex colour/);
  refuses(() => R.cleanPage({ sections: 'address,script' }), /Unknown section/);
  refuses(() => R.cleanPage({ heading: '' }), /Heading is required/);
  assert.equal(R.accentStyle('#00aa11'), '--accent:#00aa11');
  assert.equal(R.accentStyle('url(x)'), '');
});

test('the job made from a request says what was asked, in plain lines', () => {
  assert.equal(R.jobDescription({ id: 7, service: 'Roof inspection', details: 'Hail last week', preferred_times: 'after 3pm' }), 'Service: Roof inspection\nHail last week\nDays and times that suit them: after 3pm\nFrom request #7');
  assert.equal(R.jobDescription({ id: 8 }), 'From request #8');
  assert.equal(R.jobDescription({ id: 9, phone: '859-555-0100', email: 'a@example.com' }), 'Phone: 859-555-0100\nEmail: a@example.com\nFrom request #9', 'how to reach whoever asked travels with the job');
});

test('visit settings: the arrival window is one of the offered lengths; statuses come one per line with an optional alert', () => {
  assert.equal(V.cleanWindow('120'), 120);
  assert.equal(V.cleanWindow(''), 0);
  refuses(() => V.cleanWindow('45'), /arrival window/);
  const st = V.cleanStatuses('Scheduled\nOn the way | alert\n  Done |ALERT ');
  // Batch R2: a status may also "| tell" the customer. These lines do not, so tell is false.
  assert.deepEqual(st, [{ key: 'scheduled', label: 'Scheduled', notify: false, tell: false }, { key: 'on_the_way', label: 'On the way', notify: true, tell: false }, { key: 'done', label: 'Done', notify: true, tell: false }]);
  refuses(() => V.cleanStatuses('Done\ndone'), /listed twice/);
  refuses(() => V.cleanStatuses('Done | text the customer'), /only option/);
  refuses(() => V.cleanStatuses(''), /at least one/);
  assert.equal(V.statusesText(st), 'Scheduled\nOn the way | alert\nDone | alert');
});

test('arrival window text is in the calendar time zone and empty when the window is 0', () => {
  const start = Date.parse('2026-12-01T13:00:00Z'); // 8:00 AM in New York
  assert.equal(V.arrivalText(start, 120, 'America/New_York'), 'Arrives between 8:00 AM and 10:00 AM');
  assert.equal(V.arrivalText(start, 90, 'America/Chicago'), 'Arrives between 7:00 AM and 8:30 AM');
  assert.equal(V.arrivalText(start, 0, 'America/New_York'), '');
  assert.equal(V.labelFor(V.DEFAULT_STATUSES, 'on_the_way'), 'On the way');
  assert.equal(V.labelFor(V.DEFAULT_STATUSES, 'gone'), 'gone', 'a status no longer listed shows its stored key');
});
