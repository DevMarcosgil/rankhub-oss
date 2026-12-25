// D-A2-065: call-loop warning when a forward target is another RankHub number that forwards back (or the number itself).
// Pure: no database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../src/crm/phone/rules.js';

const n = (id, e164, forward_to, extra = {}) => ({ id, e164, route: 'forward', forward_to, status: 'active', ...extra });

test('forwardLoop: a pair that forwards to each other is flagged on both sides', () => {
  const a = n(1, '+15025550001', '+15025550002');
  const b = n(2, '+15025550002', '+15025550001');
  assert.deepEqual(R.forwardLoop(a, [a, b]), { self: false, e164: '+15025550002', display: '(502) 555-0002' });
  assert.deepEqual(R.forwardLoop(b, [a, b]), { self: false, e164: '+15025550001', display: '(502) 555-0001' });
  assert.match(R.loopWarning(R.forwardLoop(a, [a, b])), /forwards to \(502\) 555-0002, which forwards back here/);
});

test('forwardLoop: a number that forwards to itself is flagged', () => {
  const a = n(1, '+15025550001', '+15025550001');
  assert.equal(R.forwardLoop(a, [a]).self, true);
  assert.equal(R.loopWarning(R.forwardLoop(a, [a])), 'This number forwards to itself. Calls would loop.');
});

test('forwardLoop: one-way forwards, external targets, and non-forwarding routes are not flagged', () => {
  const a = n(1, '+15025550001', '+15025550002');
  const b = n(2, '+15025550002', '+15025550003'); // b forwards somewhere else
  assert.equal(R.forwardLoop(a, [a, b]), null, 'b does not forward back to a');
  assert.equal(R.forwardLoop(n(3, '+15025550003', '+15025559999'), []), null, 'external target');
  assert.equal(R.loopWarning(null), '');
  assert.equal(R.forwardLoop({ id: 4, e164: '+15025550004', route: 'ivr', forward_to: '+15025550001' }, [a]), null, 'ivr route does not forward');
  assert.equal(R.forwardLoop({ id: 5, e164: '+15025550005', route: 'forward', forward_to: '' }, []), null, 'no target set');
});

test('forwardLoop: a released number, and the same row listed twice, never count as the return leg', () => {
  const a = n(1, '+15025550001', '+15025550002');
  const b = n(2, '+15025550002', '+15025550001', { status: 'released' });
  assert.equal(R.forwardLoop(a, [a, b]), null, 'released number ignored');
  const dupe = n(1, '+15025550002', '+15025550001');
  assert.equal(R.forwardLoop(a, [a, dupe]), null, 'the same row (same id) is not its own return leg');
});

test('forwardLoop: ring_user counts as forwarding too', () => {
  const a = n(1, '+15025550001', '+15025550002', { route: 'ring_user' });
  const b = n(2, '+15025550002', '+15025550001', { route: 'ring_user' });
  assert.ok(R.forwardLoop(a, [a, b]));
});
