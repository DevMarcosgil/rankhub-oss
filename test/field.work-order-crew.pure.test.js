// test/field.work-order-crew.pure.test.js — Roofr lane C, RF-10: work orders sent to a crew lead. Pure rules of
// src/field/work-orders.js, src/field/gcal-sync.js and src/field/work-order-translate.js (no database): items and their
// cents math, items from a proposal option or a material order, the option toggles, the send checklist and transition,
// the crew lead's answer from the link, what the public page shows, instruction templates, the share token shape
// (hashed at rest), and which dispatch events the Google Calendar sync pushes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as wo from '../src/field/work-orders.js';
import * as gcal from '../src/field/gcal-sync.js';
import { langOf, MACHINE_NOTE } from '../src/field/work-order-translate.js';
import { hashToken, tokenHint, newUrlToken } from '../src/util/token-hash.js';

const rejects = (fn, status, re) => { try { fn(); } catch (e) { assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return; } assert.fail('expected a failure'); };
const base = (over = {}) => ({ id: 5, job_id: 3, job_code: 'J-0003', address: '12 Test Ln', status: 'dispatched', status_label: 'Sent', title: 'Tear-off', instructions: 'Start at the back.', materials_note: '', start_local: '2026-11-03T08:00', end_local: '2026-11-03T16:00',
  crew_id: null, crew_name: '', crew_lead_contact_id: 9, crew_lead: { id: 9, name: 'Luis Crew', phone: '859-555-0100', email: '' }, show_customer: true, show_costs: true, create_event: true, request_approval: true, translate_to: null,
  sent_at: '2026-10-30T12:00:00.000Z', approval_response: null, approval_note: '', approval_at: null, photo_ids: [1, 2], report_ids: [4], ...over });

test('itemsOf: the form grid (dollars -> cents, blank names dropped, two spare rows) and the API shape; bad type, cost or quantity fail 400', () => {
  const form = { item_type: ['labor', 'material', 'other', 'labor'], item_name: ['Tear-off', 'Shingles', 'Dump fee', ''], item_details: ['two layers', 'SKU S-1', '', ''], item_unit: ['sq', 'sq', 'each', ''], item_unit_cost: ['45.50', '$1,234.5', '', ''], item_qty: ['24.6', '28', '1', ''] };
  const items = wo.itemsOf(form);
  assert.deepEqual(items.map(i => [i.type, i.name, i.unit_cost_cents, i.qty, i.source]), [['labor', 'Tear-off', 4550, 24.6, 'manual'], ['material', 'Shingles', 123450, 28, 'manual'], ['other', 'Dump fee', null, 1, 'manual']]);
  assert.deepEqual(wo.itemsOf({ items: [{ type: 'material', name: 'Nails', unit_cost_cents: 500, qty: 3, source: 'order', source_id: 12 }] }).map(i => [i.type, i.unit_cost_cents, i.qty, i.source, i.source_id]), [['material', 500, 3, 'order', 12]]);
  assert.deepEqual(wo.itemsOf({}), [], 'no rows: an empty grid is allowed');
  rejects(() => wo.itemsOf({ item_type: ['gold'], item_name: ['x'] }), 400, /Item type must be one of/);
  rejects(() => wo.itemsOf({ item_type: ['labor'], item_name: ['x'], item_unit_cost: ['abc'] }), 400, /dollar amount/);
  rejects(() => wo.itemsOf({ item_type: ['labor'], item_name: ['x'], item_qty: ['-1'] }), 400, /Quantity/);
  rejects(() => wo.itemsOf({ items: [{ type: 'labor', name: 'x', unit_cost_cents: 12.5 }] }), 400, /whole cents/);
  rejects(() => wo.itemsOf({ items: Array.from({ length: wo.MAX_ITEMS + 1 }, () => ({ type: 'labor', name: 'x' })) }), 400, /at most/);
});

test('itemTotals: total = round(qty x unit cost) in integer cents; no cost counts 0; the sum and the per-type split', () => {
  const t = wo.itemTotals([{ type: 'labor', qty: 3, unit_cost_cents: 1234 }, { type: 'material', qty: 2.5, unit_cost_cents: 333 }, { type: 'other', qty: 1, unit_cost_cents: null }, { type: 'labor', qty: 0.333, unit_cost_cents: 1000 }]);
  assert.deepEqual(t.items.map(i => i.total_cents), [3702, 833, 0, 333], '832.5 rounds to 833, 333.0 stays');
  assert.equal(t.total_cents, 3702 + 833 + 333);
  assert.deepEqual(t.by_type, { labor: 4035, material: 833, other: 0 });
  assert.ok(Number.isInteger(t.total_cents));
});

test('itemsFromProposalOption / itemsFromOrder: material -> material, labor -> labor, anything else -> other; adjusted quantities; zero-quantity lines out; the source is remembered', () => {
  const option = { key: 'best', lines: [{ name: 'Shingles', type: 'material', qty: 26, adjusted_qty: 28, unit: 'sq', unit_cost_cents: 9000, sku: 'S-1', catalog_id: 11 }, { name: 'Install', type: 'labor', qty: 24.6, unit: 'sq', unit_cost_cents: 15000 }, { name: 'Dump fee', type: 'other', qty: 1, unit: 'each', unit_cost_cents: 45000 }, { name: 'Vent', type: 'material', qty: 0, unit: 'each', unit_cost_cents: null }] };
  const items = wo.itemsFromProposalOption(option, 7);
  assert.deepEqual(items.map(i => [i.type, i.name, i.qty, i.unit_cost_cents, i.details, i.source, i.source_id, i.catalog_id]), [['material', 'Shingles', 28, 9000, 'SKU S-1', 'proposal', 7, 11], ['labor', 'Install', 24.6, 15000, '', 'proposal', 7, null], ['other', 'Dump fee', 1, 45000, '', 'proposal', 7, null]]);
  const order = { id: 12, lines: [{ name: 'Shingles', supplier: 'ABC', sku: 'S-1', qty: 28, unit: 'sq', unit_cost_cents: 9000 }, { name: 'Vent', supplier: '', sku: null, qty: 0, unit: 'each', unit_cost_cents: null }] };
  assert.deepEqual(wo.itemsFromOrder(order).map(i => [i.type, i.name, i.qty, i.details, i.source, i.source_id]), [['material', 'Shingles', 28, 'ABC - SKU S-1', 'order', 12]]);
  assert.equal(wo.itemTotals(wo.itemsFromProposalOption(option)).total_cents, 28 * 9000 + Math.round(24.6 * 15000) + 45000);
});

test('fieldsOf: the option toggles default on, a hidden-0 + checkbox-1 pair resolves to the last value, translate_to is "es" or nothing, a field left out keeps its value', () => {
  const f = wo.fieldsOf({ title: 'Tear-off' });
  assert.deepEqual([f.show_customer, f.show_costs, f.create_event, f.request_approval, f.translate_to], [1, 1, 1, 1, null]);
  const g = wo.fieldsOf({ title: 'Tear-off', show_customer: ['0', '1'], show_costs: ['0'], create_event: 'off', request_approval: 'on', translate_to: ['', 'es'] });
  assert.deepEqual([g.show_customer, g.show_costs, g.create_event, g.request_approval, g.translate_to], [1, 0, 0, 1, 'es']);
  assert.equal(wo.fieldsOf({ title: 'x', translate_to: 'fr' }).translate_to, null, 'only Spanish is offered');
  const kept = wo.fieldsOf({ instructions: 'new' }, { title: 'Old', show_costs: 0, translate_to: 'es', create_event: 0 });
  assert.deepEqual([kept.title, kept.instructions, kept.show_costs, kept.translate_to, kept.create_event, kept.show_customer], ['Old', 'new', 0, 'es', 0, 1]);
  rejects(() => wo.fieldsOf({ title: '' }), 400, /Title is required/);
  rejects(() => wo.fieldsOf({ title: 'x', scheduled_start: '2026-11-03T10:00', scheduled_end: '2026-11-03T09:00' }), 400, /End must be after start/);
});

test('sendChecklist / sendTransition: no crew lead and no crew blocks; a missing start or instructions only warns; a started, done or canceled work order cannot be sent', () => {
  assert.deepEqual(wo.sendChecklist(base({ scheduled_start: '2026-11-03T13:00:00Z' })), []);
  const c = wo.sendChecklist({ crew_lead_contact_id: null, crew_id: null, scheduled_start: null, instructions: '' });
  assert.deepEqual(c.map(x => [x.code, x.blocks]), [['lead', true], ['start', false], ['instructions', false]]);
  assert.deepEqual(wo.sendChecklist({ crew_lead_contact_id: null, crew_id: 2, scheduled_start: 'x', instructions: 'go' }), [], 'a crew alone is enough');
  for (const s of ['draft', 'dispatched', 'accepted', 'declined']) assert.equal(wo.sendTransition(s), 'dispatched');
  for (const s of ['in_progress', 'done', 'canceled']) rejects(() => wo.sendTransition(s), 409, /cannot be sent/);
  assert.equal(wo.shareUrl('abc', 'https://x.test'), 'https://x.test/share/work-order/abc');
});

test('approvalTransition: accepted / declined from the link while sent, accepted or declined; a decline needs a note; not when not asked, not on a draft, not once started or done', () => {
  assert.deepEqual(wo.approvalTransition(base(), 'accepted'), { status: 'accepted', approval_response: 'accepted' });
  assert.deepEqual(wo.approvalTransition(base({ status: 'accepted' }), 'DECLINED', 'rain'), { status: 'declined', approval_response: 'declined' }, 'the lead may change the answer');
  assert.deepEqual(wo.approvalTransition(base({ status: 'declined' }), 'accepted'), { status: 'accepted', approval_response: 'accepted' });
  rejects(() => wo.approvalTransition(base(), 'declined', ''), 400, /Say why/);
  rejects(() => wo.approvalTransition(base(), 'maybe'), 400, /accepted.*declined/);
  rejects(() => wo.approvalTransition(base({ request_approval: false }), 'accepted'), 409, /did not ask/);
  rejects(() => wo.approvalTransition(base({ status: 'draft' }), 'accepted'), 409, /not sent yet/);
  rejects(() => wo.approvalTransition(base({ status: 'in_progress' }), 'accepted'), 409, /no longer takes/);
  rejects(() => wo.approvalTransition(base({ status: 'done' }), 'declined', 'x'), 409, /no longer takes/);
  assert.deepEqual(wo.APPROVAL_RESPONSES, ['accepted', 'declined']);
});

test('publicView: the customer only with show_customer, costs only with show_costs, the Spanish copy replaces the text fields, approval.open follows the status', () => {
  const items = [{ type: 'labor', name: 'Tear-off', details: '', unit: 'sq', qty: 2, unit_cost_cents: 4550 }];
  const job = { customer_name: 'Dana Ross', customer_phone: '859-555-0199' };
  const v = wo.publicView(base(), { items, job, business: 'Test Roofing' });
  assert.deepEqual(v.customer, { name: 'Dana Ross', phone: '859-555-0199' });
  assert.equal(v.items[0].total_cents, 9100); assert.equal(v.total_cents, 9100); assert.equal(v.show_costs, true); assert.equal(v.business, 'Test Roofing');
  assert.deepEqual(v.approval, { asked: true, response: null, note: '', at: null, open: true });
  assert.equal(v.lang, 'en'); assert.equal(v.machine, false); assert.equal(v.title, 'Tear-off');
  const hidden = wo.publicView(base({ show_customer: false, show_costs: false, status: 'done' }), { items, job });
  assert.equal(hidden.customer, null); assert.equal(hidden.items[0].unit_cost_cents, null); assert.equal(hidden.items[0].total_cents, null); assert.equal(hidden.total_cents, null);
  assert.equal(hidden.items[0].qty, 2, 'quantities always show'); assert.equal(hidden.approval.open, false, 'done: no answer taken');
  assert.equal(hidden.address, '12 Test Ln', 'the job address always shows: the crew has to get there');
  const es = wo.publicView(base(), { items, job, copy: { lang: 'es', machine: true, fields: { title: 'Desmontaje', instructions: 'Empiece por atrás.' } } });
  assert.equal(es.lang, 'es'); assert.equal(es.machine, true); assert.equal(es.title, 'Desmontaje'); assert.equal(es.instructions, 'Empiece por atrás.'); assert.equal(es.materials_note, '', 'a field without a copy falls back to the original');
  assert.deepEqual(v.photo_ids, [1, 2]); assert.deepEqual(v.report_ids, [4]);
  assert.equal(wo.sharedPhotoId(base(), '2'), 2); assert.equal(wo.sharedPhotoId(base(), 3), null); assert.equal(wo.sharedReportId(base(), 4), 4); assert.equal(wo.sharedReportId(base(), 1), null);
});

test('appendInstructions: a template pastes after a blank line, alone when the instructions are empty, never past 5,000 characters', () => {
  assert.equal(wo.appendInstructions('', 'Wear harnesses.'), 'Wear harnesses.');
  assert.equal(wo.appendInstructions('Start at the back.\n', '  Wear harnesses. '), 'Start at the back.\n\nWear harnesses.');
  rejects(() => wo.appendInstructions('x'.repeat(4990), 'y'.repeat(20)), 400, /over 5,000/);
});

test('share token: shown once, 32 random bytes as base64url, only its SHA-256 and a 6-character hint stored; a token of the wrong shape never reaches the database', async () => {
  const t = newUrlToken();
  assert.match(t, /^[A-Za-z0-9_-]{43}$/);
  assert.match(hashToken(t), /^[0-9a-f]{64}$/); assert.notEqual(hashToken(t), t); assert.equal(tokenHint(t), t.slice(-6));
  assert.equal(await wo.readByShareToken('short'), null);
  assert.equal(await wo.readByShareToken('bad token with spaces and more characters here!!'), null);
  assert.equal(await wo.readByShareToken(''), null);
});

test('gcal-sync: a dispatch event is pushed once the work order is sent and asks for an event; a draft or "no event" one stays out; rows from before lane C still push', () => {
  const ev = (over = {}) => ({ kind: 'dispatch', id: 'wo-3', job_id: 5, user_id: null, title: 'WO', sub: '', date: '2026-11-03', time: '08:00', start: '2026-11-03T13:00:00.000Z', end: null, all_day: false, crew: 'Luis Crew', href: '', ...over });
  assert.equal(gcal.dispatchWanted(ev()), true, 'legacy row: no lane C fields');
  assert.equal(gcal.dispatchWanted(ev({ wo_status: 'dispatched', create_event: true, sent: true })), true);
  assert.equal(gcal.dispatchWanted(ev({ wo_status: 'draft', create_event: true, sent: false })), false);
  assert.equal(gcal.dispatchWanted(ev({ wo_status: 'dispatched', create_event: false, sent: true })), false);
  assert.equal(gcal.dispatchWanted(ev({ wo_status: 'accepted', create_event: 0, sent: true })), false);
  assert.equal(gcal.dispatchWanted({ kind: 'appointment', user_id: 1 }), true, 'other kinds are not its business');
  const events = [ev({ id: 'wo-1', wo_status: 'draft', create_event: true, sent: false }), ev({ id: 'wo-2', wo_status: 'dispatched', create_event: true, sent: true }), ev({ id: 'wo-3', wo_status: 'dispatched', create_event: false, sent: true }), ev({ id: 'wo-4' })];
  assert.deepEqual(gcal.selectAssigned(events, { userId: 1, jobIds: new Set([5]) }).map(e => e.id), ['wo-2', 'wo-4']);
  const desired = gcal.buildDesired(events, { account: { id: 1, calendar_id: 'c@x' }, userId: 1, jobIds: new Set([5]), canMoney: true, appUrl: 'https://x.test' });
  assert.deepEqual([...desired.keys()], ['dispatch:wo-2', 'dispatch:wo-4']);
});

test('requestProjectSync: one deduped job per enabled, active calendar account of the project; nothing when none; never throws', async () => {
  const calls = [];
  const store = { async listAccounts() { return [{ id: 1, sync_enabled: 1, status: 'active' }, { id: 2, sync_enabled: 0, status: 'active' }, { id: 3, sync_enabled: 1, status: 'paused' }]; } };
  const out = await gcal.requestProjectSync({ workspaceId: 1, projectId: 2 }, { store, enqueueJob: async a => { calls.push(a.id); } });
  assert.deepEqual(out, { queued: 1, accounts: 1 }); assert.deepEqual(calls, [1]);
  assert.deepEqual(await gcal.requestProjectSync({ workspaceId: 1, projectId: 2 }, { store: { async listAccounts() { return []; } }, enqueueJob: async () => { throw new Error('no'); } }), { queued: 0, accounts: 0 });
  const failing = await gcal.requestProjectSync({ workspaceId: 1, projectId: 2 }, { store: { async listAccounts() { throw new Error('db down'); } } });
  assert.equal(failing.queued, 0); assert.match(failing.reason, /db down/);
  const half = await gcal.requestProjectSync({ workspaceId: 1, projectId: 2 }, { store, enqueueJob: async () => { throw new Error('queue full'); } });
  assert.deepEqual(half, { queued: 0, accounts: 1 }, 'a failed enqueue is swallowed: the scheduler retries on its tick');
});

test('translation: only Spanish is offered and the machine note exists in both languages', () => {
  assert.equal(langOf('es'), 'es'); assert.equal(langOf('ES'), 'es'); assert.equal(langOf('fr'), 'en'); assert.equal(langOf(undefined), 'en');
  assert.match(MACHINE_NOTE.es, /Traducido/); assert.match(MACHINE_NOTE.en, /Machine-translated/);
  assert.deepEqual(wo.ITEM_TYPES, ['labor', 'material', 'other']);
  assert.equal(wo.WO_STATUS_LABELS.dispatched, 'Sent', 'the office chip says Sent for a dispatched work order');
  assert.equal(wo.WO_STATUS_LABELS.viewed, 'Viewed');
  assert.equal(wo.WO_STATUS_LABELS.declined, 'Rejected');
  assert.equal(wo.WO_STATUS_LABELS.done, 'Completed');
});
