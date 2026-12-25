// test/field.crew-docs.pure.test.js - Roofr walk lane L4 (RX-w4-39), no database: a crew paper's expiry flag and the add form.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docStatus, docInput, SOON_DAYS } from '../src/field/crew-docs.js';

test('expiry flag: none, ok, soon (inside 30 days, today included) and expired (before today)', () => {
  assert.equal(SOON_DAYS, 30);
  assert.equal(docStatus(null, '2026-11-01'), 'none'); assert.equal(docStatus('', '2026-11-01'), 'none');
  assert.equal(docStatus('2026-10-31', '2026-11-01'), 'expired');
  assert.equal(docStatus('2026-11-01', '2026-11-01'), 'soon', 'expires today is not yet expired');
  assert.equal(docStatus('2026-12-01', '2026-11-01'), 'soon', 'exactly 30 days');
  assert.equal(docStatus('2026-12-02', '2026-11-01'), 'ok');
  assert.equal(docStatus(new Date('2027-06-01T00:00:00Z'), '2026-11-01'), 'ok');
});
test('add form: a name is required, the expiry must be a real date, blank expiry is allowed', () => {
  assert.deepEqual(docInput({ name: ' Insurance certificate ', reference: 'Drive folder', expires_on: '2027-03-01' }), { name: 'Insurance certificate', reference: 'Drive folder', expires_on: '2027-03-01' });
  assert.deepEqual(docInput({ name: 'License' }), { name: 'License', reference: '', expires_on: null });
  assert.throws(() => docInput({ name: '' }), /Name/);
  assert.throws(() => docInput({ name: 'x', expires_on: '2027-02-30' }), /date/);
  assert.throws(() => docInput({ name: 'x', expires_on: 'soon' }), /date/);
  assert.throws(() => docInput({ name: 'x'.repeat(121) }), /too long/);
});
