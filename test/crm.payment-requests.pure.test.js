// test/crm.payment-requests.pure.test.js — Roofr re-audit row RF-11 (lane D), no database: payment requests are not
// payments. A percent request follows the invoice total, a fixed one is what was typed, the remainder is the total
// less every other live request; a request never asks for more than is left; the prerequisites (due date, a line)
// name what is missing; the QuickBooks link reads "not connected" when no credential exists. Figures are fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveAmounts, plannedAmount, readiness, assertReady, requestSummary, matchingRequest, percentBp, centsText, KINDS, STATUSES } from '../src/crm/payment-requests.js';
import { hasCredential, linkState, NOT_CONNECTED, CREDENTIAL_KEYS } from '../src/crm/quickbooks-link.js';

const throws = (fn, re, status) => assert.throws(fn, (e) => { assert.ok(e.crm, 'a CrmError'); assert.match(e.message, re); if (status) assert.equal(e.statusCode, status); return true; });
const TOTAL = 573360; // $5,733.60: the observed line at 6 % tax plus a $900 labor line

test('amounts: percent follows the total, fixed is as typed, remainder = total minus the other live requests', () => {
  const rows = [
    { id: 1, kind: 'percent', percent_bp: 3000, amount_cents: 0, status: 'requested', due_date: new Date('2026-11-05T00:00:00Z') },
    { id: 2, kind: 'fixed', percent_bp: 0, amount_cents: 100000, status: 'requested', due_date: null },
    { id: 3, kind: 'fixed', percent_bp: 0, amount_cents: 999999, status: 'cancelled', due_date: null },
    { id: 4, kind: 'remainder', percent_bp: 0, amount_cents: 0, status: 'requested', due_date: '2026-12-01' },
  ];
  const r = resolveAmounts(rows, TOTAL);
  assert.equal(r[0].resolved_cents, 172008, '30 % of 5,733.60');
  assert.equal(r[0].due_date, '2026-11-05', 'dates read as YYYY-MM-DD');
  assert.equal(r[1].resolved_cents, 100000);
  assert.equal(r[2].resolved_cents, 999999, 'a cancelled request keeps its figure for the record');
  assert.equal(r[3].resolved_cents, TOTAL - 172008 - 100000, 'the remainder skips the cancelled one');
  assert.equal(resolveAmounts(rows, 200000)[3].resolved_cents, 200000 - 60000 - 100000, 'and moves with the total');
  assert.equal(resolveAmounts(rows, 100000)[3].resolved_cents, 0, 'never below zero');
  assert.deepEqual(KINDS, ['percent', 'fixed', 'remainder']); assert.deepEqual(STATUSES, ['requested', 'paid', 'cancelled']);
});

test('a new request never asks for more than is left; one remainder at a time; nothing on a zero invoice', () => {
  const have = [{ id: 1, kind: 'percent', percent_bp: 3000, amount_cents: 0, status: 'requested' }];
  assert.equal(plannedAmount({ kind: 'fixed', amount_cents: 100000 }, have, TOTAL), 100000n);
  assert.equal(plannedAmount({ kind: 'percent', percent_bp: 7000 }, have, TOTAL), 401352n, '70 % = exactly what is left');
  throws(() => plannedAmount({ kind: 'percent', percent_bp: 7001 }, have, TOTAL), /Only \$4,013\.52 is left to request/, 400);
  throws(() => plannedAmount({ kind: 'fixed', amount_cents: 0 }, have, TOTAL), /more than zero/, 400);
  assert.equal(plannedAmount({ kind: 'remainder' }, have, TOTAL), 401352n);
  throws(() => plannedAmount({ kind: 'remainder' }, [...have, { id: 2, kind: 'remainder', status: 'requested' }], TOTAL), /already has a remainder/, 409);
  assert.equal(plannedAmount({ kind: 'remainder' }, [...have, { id: 2, kind: 'remainder', status: 'cancelled' }], TOTAL), 401352n, 'a cancelled remainder does not block a new one');
  throws(() => plannedAmount({ kind: 'remainder' }, [{ id: 1, kind: 'fixed', amount_cents: TOTAL, status: 'requested' }], TOTAL), /Nothing is left/, 409);
  throws(() => plannedAmount({ kind: 'fixed', amount_cents: 100 }, [], 0), /total is zero/, 409);
  assert.equal(percentBp('30'), 3000); assert.equal(percentBp('12.5%'), 1250); throws(() => percentBp('0'), /more than 0/); throws(() => percentBp('100.01'), /at most 100/);
  assert.equal(centsText('1,250.00'), 125000n); throws(() => centsText('ten'), /dollar amount/);
});

test('prerequisites: the message names the missing due date and line item', () => {
  assert.deepEqual(readiness({ due_date: null, lineCount: 0 }), { ready: false, missing: ['an invoice due date', 'at least one line item'] });
  assert.deepEqual(readiness({ due_date: '2026-11-05', lineCount: 0 }), { ready: false, missing: ['at least one line item'] });
  assert.deepEqual(readiness({ due_date: new Date('2026-11-05T00:00:00Z'), lineCount: 2 }), { ready: true, missing: [] });
  throws(() => assertReady({ due_date: null, lineCount: 0 }), /not ready for a payment yet\. It still needs an invoice due date and at least one line item\. Edit the invoice, then record the payment\./, 409);
  throws(() => assertReady({ due_date: null, lineCount: 3 }), /still needs an invoice due date\./, 409);
  assert.equal(assertReady({ due_date: '2026-11-05', lineCount: 1 }).ready, true);
});

test('summary and matching: requested, settled, open, not yet requested; balance due stays total minus payments', () => {
  const rows = resolveAmounts([
    { id: 1, kind: 'percent', percent_bp: 3000, amount_cents: 0, status: 'paid' },
    { id: 2, kind: 'fixed', percent_bp: 0, amount_cents: 100000, status: 'requested' },
    { id: 3, kind: 'fixed', percent_bp: 0, amount_cents: 5000, status: 'cancelled' },
  ], TOTAL);
  const s = requestSummary(rows, { total_cents: TOTAL, paid_cents: 172008, credited_cents: 0 });
  assert.deepEqual(s, { requested_cents: 272008, settled_cents: 172008, open_cents: 100000, unrequested_cents: TOTAL - 272008, balance_cents: TOTAL - 172008 });
  assert.equal(matchingRequest(rows, 100000)?.id, 2);
  assert.equal(matchingRequest(rows, 172008), null, 'a paid request is not matched again');
  assert.equal(matchingRequest(rows, 5000), null, 'nor a cancelled one');
});

test('QuickBooks: no credential = "not connected" with the pending item named; a credential changes only the wording', () => {
  assert.deepEqual(CREDENTIAL_KEYS, ['QUICKBOOKS_CLIENT_ID', 'QUICKBOOKS_CLIENT_SECRET', 'QUICKBOOKS_REALM_ID']);
  assert.equal(hasCredential({}), false);
  assert.equal(hasCredential({ QUICKBOOKS_CLIENT_ID: 'x', QUICKBOOKS_CLIENT_SECRET: ' ', QUICKBOOKS_REALM_ID: 'r' }), false, 'a blank value is no credential');
  assert.equal(hasCredential({ QUICKBOOKS_CLIENT_ID: 'x', QUICKBOOKS_CLIENT_SECRET: 'y', QUICKBOOKS_REALM_ID: 'r' }), true);
  const none = linkState(null, false);
  assert.equal(none.status, 'not_connected'); assert.equal(none.connected, false); assert.equal(none.message, NOT_CONNECTED); assert.match(NOT_CONNECTED, /PENDING-MARCOS item 27/);
  assert.deepEqual(none.outdated_fields, []); assert.equal(none.quickbooks_id, null);
  // a stored row from an earlier attempt still reads not connected while the credential is missing
  const stored = linkState({ quickbooks_id: null, status: 'not_connected', outdated_fields: null, last_sync_at: null, last_message: NOT_CONNECTED }, false);
  assert.equal(stored.status, 'not_connected');
  // with a credential: never synced, linked, or outdated when fields changed since the sync
  assert.equal(linkState(null, true).status, 'never');
  assert.equal(linkState({ quickbooks_id: '1042', outdated_fields: '[]', last_sync_at: '2026-10-30', last_message: 'ok' }, true).status, 'linked');
  const stale = linkState({ quickbooks_id: '1042', outdated_fields: '["line_items","discount"]', last_sync_at: '2026-10-30', last_message: 'ok' }, true);
  assert.equal(stale.status, 'outdated'); assert.deepEqual(stale.outdated_fields, ['line_items', 'discount']);
  assert.deepEqual(linkState({ quickbooks_id: '1', outdated_fields: '{bad json', last_message: '' }, true).outdated_fields, [], 'bad JSON reads as nothing outdated');
});
