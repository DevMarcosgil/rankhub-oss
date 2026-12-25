// test/field.helpers.test.js — pure parsing helpers used by forms, chat and the sheet import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { centsOf, dateOf, lastNameOf, money, businessDay, businessTime, STATUSES, TYPES } = await import('../src/field/store.js');

test('money parses the way people type it and refuses guesses', () => {
  assert.equal(centsOf('$14,200'), 1420000);
  assert.equal(centsOf('1500.5'), 150050);
  assert.equal(centsOf(' 150 '), 15000);
  assert.equal(centsOf('0'), 0);
  assert.equal(centsOf(''), null);
  assert.equal(centsOf(undefined), null);
  for (const bad of ['1.500', 'about 1500', '-20', '12.345', '1,50,0x']) assert.throws(() => centsOf(bad), /dollar amount/, bad);
});

test('dates accept the sheet formats and refuse impossible days', () => {
  assert.equal(dateOf('2026-10-02'), '2026-10-02');
  assert.equal(dateOf('7/20/2026'), '2026-07-20');
  assert.equal(dateOf('7/20/26'), '2026-07-20');
  assert.equal(dateOf(''), null);
  assert.throws(() => dateOf('2/30/2026'), /not a real date/);
  assert.throws(() => dateOf('next tuesday'), /date like/);
});

test('job id suffix is a clean last name', () => {
  assert.equal(lastNameOf('Russ Smith'), 'Smith');
  assert.equal(lastNameOf('Marigold'), 'Marigold');
  assert.equal(lastNameOf("Pat O'Brien"), 'OBrien');
  assert.equal(lastNameOf('john smith jr.'), 'Smith');
  assert.equal(lastNameOf('Bob Smith III'), 'Smith');
  assert.equal(lastNameOf('Smith, Jr.'), 'Smith');
  assert.equal(lastNameOf('Ana Núñez'), 'Nunez');
  assert.equal(lastNameOf('Hans Müller'), 'Muller');
  assert.equal(lastNameOf('  '), 'Job');
});

test('enums and money formatting', () => {
  assert.equal(STATUSES[0], 'Needs Bid'); assert.equal(STATUSES.at(-1), 'Canceled');
  assert.ok(TYPES.includes('Reroof'));
  assert.equal(money(1420000), '$14,200.00');
});

test('money accepts only plain digits or correct thousands grouping', () => {
  assert.equal(centsOf('1,234,567.89'), 123456789);
  assert.equal(centsOf('$999'), 99900);
  assert.equal(centsOf('1234567'), 123456700);
  assert.equal(centsOf('$1,500.00'), 150000);
  for (const bad of ['1234,567', ',500', '1,23', '12,3456', '1,,500', '$,500', '1,500,', '1,500.', '$$500']) assert.throws(() => centsOf(bad), /dollar amount/, bad);
});

test('business day and Job ID year follow Eastern time, not UTC', () => {
  assert.deepEqual(businessDay(new Date('2026-10-03T02:30:00Z')), { date: '2026-10-02', yy: 26 }, '10:30 pm EDT is still Oct 2');
  assert.deepEqual(businessDay(new Date('2026-12-31T23:30:00Z')), { date: '2026-12-31', yy: 26 }, '6:30 pm EST on Dec 31');
  assert.deepEqual(businessDay(new Date('2027-01-01T03:00:00Z')), { date: '2026-12-31', yy: 26 }, '10 pm EST on Dec 31 is not next year yet');
  assert.deepEqual(businessDay(new Date('2027-01-01T05:00:00Z')), { date: '2027-01-01', yy: 27 }, 'midnight EST rolls the year');
  assert.equal(businessTime(new Date('2026-10-03T02:30:00Z')), '2026-10-02 22:30');
  assert.equal(businessTime('2026-01-15T17:05:00Z'), '2026-01-15 12:05');
});
