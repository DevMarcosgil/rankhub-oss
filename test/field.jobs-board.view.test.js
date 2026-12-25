// Pure tests for src/field/board-view.js (lane E, RX-w1-08..29). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as v from '../src/field/board-view.js';

const NOW = new Date('2026-10-30T15:00:00Z');
const J = (id, o = {}) => ({ id, job_code: `26-${id}`, address: `${id} Main St`, status: 'Needs Bid', price_cents: null, updated_at: '2026-10-29 10:00:00', created_at: '2026-10-01 10:00:00', status_changed_at: '2026-10-25 10:00:00', ...o });

test('stage categories: six, derived from kind and journey step', () => {
  assert.equal(v.stageCategory({ kind: 'open', journey_step: 'new_lead' }), 'incoming');
  assert.equal(v.stageCategory({ kind: 'open', journey_step: 'bid_sent' }), 'qualified');
  assert.equal(v.stageCategory({ kind: 'won', journey_step: 'scheduled' }), 'won');
  assert.equal(v.stageCategory({ kind: 'won', journey_step: 'invoiced' }), 'completed');
  assert.equal(v.stageCategory({ kind: 'done' }), 'completed');
  assert.equal(v.stageCategory({ kind: 'lost', label: 'Canceled' }), 'lost');
  assert.equal(v.stageCategory({ kind: 'lost', label: 'Out of area' }), 'unqualified');
  assert.equal(v.STAGE_CATEGORIES.length, 6);
});

test('cannot hide the last visible stage of a category', () => {
  const sts = [{ id: 1, kind: 'open', journey_step: 'visit_scheduled', hidden: 0 }, { id: 2, kind: 'open', journey_step: 'bid_sent', hidden: 0 }, { id: 3, kind: 'lost', label: 'Canceled', hidden: 0 }];
  assert.equal(v.canHideStage(sts, 1).ok, true);
  const after = [{ ...sts[0], hidden: 1 }, sts[1], sts[2]];
  const r = v.canHideStage(after, 2);
  assert.equal(r.ok, false); assert.equal(r.category, 'qualified'); assert.match(r.reason, /at least one visible stage/);
  assert.equal(v.canHideStage(sts, 3).ok, false);
  assert.equal(v.canHideStage(sts, 999).ok, true, 'unknown stage is not blocked here');
  assert.equal(v.categoryCounts(sts).qualified, 2);
});

test('sort menu: 16 keys, bad key falls back, blanks always last', () => {
  assert.equal(Object.keys(v.SORTS).length, 16);
  assert.equal(v.sortKeyOf('nope'), 'updated_desc');
  const jobs = [J(1, { price_cents: 500 }), J(2, { price_cents: null }), J(3, { price_cents: 900 })];
  assert.deepEqual(v.sortJobs(jobs, 'value_desc').map(j => j.id), [3, 1, 2]);
  assert.deepEqual(v.sortJobs(jobs, 'value_asc').map(j => j.id), [1, 3, 2], 'no value stays last ascending too');
  const addr = [J(1, { address: 'b' }), J(2, { address: 'A' }), J(3, { address: '' })];
  assert.deepEqual(v.sortJobs(addr, 'address_asc').map(j => j.id), [2, 1, 3]);
  assert.deepEqual(v.sortJobs(addr, 'address_desc').map(j => j.id), [1, 2, 3]);
  const close = [J(1, { close_date: '2026-12-01' }), J(2, { close_date: '2026-11-01' }), J(3)];
  assert.deepEqual(v.sortJobs(close, 'close_asc').map(j => j.id), [2, 1, 3]);
  const stage = [J(1, { status_changed_at: '2026-10-29 10:00:00' }), J(2, { status_changed_at: '2026-10-01 10:00:00' })];
  assert.deepEqual(v.sortJobs(stage, 'stage_time_desc', { now: NOW }).map(j => j.id), [2, 1]);
  const ids = [J(1, { job_code: '26-10' }), J(2, { job_code: '26-9' })];
  assert.deepEqual(v.sortJobs(ids, 'job_id_asc').map(j => j.id), [2, 1], 'job ids sort as numbers inside text');
});

test('date presets: ranges are exact', () => {
  assert.deepEqual(v.presetRange('last_7', '2026-10-30'), { from: '2026-10-24', to: '2026-10-30' });
  assert.deepEqual(v.presetRange('this_month', '2026-02-10'), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(v.presetRange('last_month', '2026-01-15'), { from: '2025-12-01', to: '2025-12-31' });
  assert.deepEqual(v.presetRange('next_month', '2026-12-05'), { from: '2027-01-01', to: '2027-01-31' });
  assert.deepEqual(v.presetRange('ytd', '2026-10-30'), { from: '2026-01-01', to: '2026-10-30' });
  assert.deepEqual(v.presetRange('overdue', '2026-10-30'), { from: '', to: '2026-10-29' });
  assert.equal(v.presetRange('bogus', '2026-10-30'), null);
});

test('filters: stages, updated, close date, lead source with Unassigned, creation source, owner', () => {
  const jobs = [
    J(1, { status: 'Sold', lead_source: 'Google', close_date: '2026-11-02', owner_user_id: 7, creation_source: 'website' }),
    J(2, { status: 'Needs Bid', lead_source: '', updated_at: '2026-09-01 10:00:00' }),
    J(3, { status: 'Sold', lead_source: 'google', close_date: '2026-10-01', owner_user_id: 8 }),
  ];
  const f = (s) => v.filterJobs(jobs, v.parseViewState(s), { today: '2026-10-30' }).map(j => j.id);
  assert.deepEqual(f({}), [1, 2, 3]);
  assert.deepEqual(f({ stages: 'Sold' }), [1, 3]);
  assert.deepEqual(f({ updated: 'last_7' }), [1, 3]);
  assert.deepEqual(f({ close: 'next_7' }), [1]);
  assert.deepEqual(f({ close: 'overdue' }), [3]);
  assert.deepEqual(f({ close: 'none' }), [2]);
  assert.deepEqual(f({ lead_source: 'GOOGLE' }), [1, 3], 'case-insensitive');
  assert.deepEqual(f({ lead_source: v.UNASSIGNED }), [2]);
  assert.deepEqual(f({ source: 'website' }), [1]);
  assert.deepEqual(f({ source: 'user' }), [2, 3], 'jobs without a source count as added by a person');
  assert.deepEqual(f({ owner: '8' }), [3]);
  assert.deepEqual(f({ stages: 'Sold', owner: '7' }), [1]);
  assert.equal(v.parseViewState({ updated: 'bad', source: 'bad', owner: 'x' }).updated, undefined);
});

test('view summary and per-user serialization (board and list keep separate state; list keeps columns)', () => {
  assert.equal(v.viewSummary({}), 'None');
  assert.match(v.viewSummary({ stages: ['Sold'], close: 'overdue', lead_source: v.UNASSIGNED }), /1 stage · Close: Past due · Lead source: Unassigned/);
  assert.equal(v.activeFilterCount({ stages: [], close: 'overdue' }), 1);
  const text = v.serializeViewState({ sort: 'value_desc', stages: 'Sold,Paid', close: 'next_7' }, ['stage', 'value', 'zzz']);
  const back = v.deserializeViewState(text);
  assert.deepEqual(back, { sort: 'value_desc', stages: ['Sold', 'Paid'], close: 'next_7', columns: ['value', 'stage'] });
  assert.deepEqual(v.deserializeViewState('not json'), { sort: 'updated_desc' });
  assert.deepEqual(v.deserializeViewState(null), { sort: 'updated_desc' });
});

test('list grid: 18 columns, default set, order is the catalog order, money gate', () => {
  assert.equal(v.LIST_COLUMNS.length, 18);
  assert.deepEqual(v.listColumnsOf(''), [...v.DEFAULT_LIST_COLUMNS]);
  assert.deepEqual(v.listColumnsOf('value,address'), ['address', 'value']);
  const job = J(5, { customer_name: 'Pat Doe', price_cents: 123456, owner_user_id: 3, close_date: new Date('2026-11-05T12:00:00Z'), sales_rep: 'Sam' });
  const ctx = { now: NOW, owners: new Map([['3', 'Workspace Owner']]), workflow: 'Default', tasks: { 5: { completed: 1, total: 3, overdue: 1, blocking: 0 } }, docs: { 5: { reports: 2, proposal: 'sent' } }, labels: { 5: [{ name: 'Rush' }, { name: 'Insurance' }] } };
  const all = v.LIST_COLUMNS.map(c => c.key);
  const g = v.listGrid([job], all, ctx);
  const cell = k => g.rows[0].cells[g.head.findIndex(h => h.key === k)];
  assert.equal(cell('value'), '$1,234.56'); assert.equal(cell('contact'), 'Pat Doe'); assert.equal(cell('owner'), 'Workspace Owner');
  assert.equal(cell('tasks'), '1/3, 1 overdue'); assert.equal(cell('reports'), '2'); assert.equal(cell('proposals'), 'sent');
  assert.equal(cell('tags'), 'Rush, Insurance'); assert.equal(cell('close'), '2026-11-05'); assert.equal(cell('workflow'), 'Default');
  assert.equal(cell('assignees'), 'Sam'); assert.equal(cell('updated'), '1 d ago'); assert.equal(cell('in_stage'), '5 days in stage');
  const hidden = v.listGrid([job], ['value'], { ...ctx, hideMoney: true });
  assert.equal(hidden.rows[0].cells[0], '', 'a role without money.view never gets the amount');
});

test('header clicks: same field flips, a new field starts in its natural direction', () => {
  assert.equal(v.nextSort('updated_desc', 'updated'), 'updated_asc');
  assert.equal(v.nextSort('updated_asc', 'updated'), 'updated_desc');
  assert.equal(v.nextSort('updated_desc', 'name'), 'name_asc');
  assert.equal(v.nextSort('name_asc', 'value'), 'value_desc');
  assert.equal(v.nextSort('name_asc', 'tasks'), 'name_asc', 'a field with no sort key keeps the current sort');
  assert.ok(v.LIST_COLUMNS.filter(c => c.sort).length >= 3);
});

test('card chips: title falls back to address, report and proposal chips, ago, owner initials', () => {
  assert.equal(v.jobTitle({ id: 1, job_name: ' Smith roof ', address: '1 A St' }), 'Smith roof');
  assert.equal(v.jobTitle({ id: 1, address: '1 A St' }), '1 A St');
  assert.equal(v.jobTitle({ id: 9 }), 'Job 9');
  const c = v.cardChips(J(1, { owner_user_id: 4 }), { docs: { reports: 2, proposal: 'in_review' }, owners: new Map([['4', 'Ana Ruiz']]), now: NOW });
  assert.deepEqual(c.chips.map(x => x.text), ['2 measurements', 'Proposal: in review']);
  assert.equal(c.owner_initials, 'AR'); assert.equal(c.updated, '1 d ago'); assert.equal(c.in_stage, '5 days in stage');
  assert.equal(v.cardChips(J(2, { status_changed_at: NOW }), { now: NOW }).in_stage, 'New to stage');
  assert.equal(v.agoText('2026-10-30 14:59:30', NOW), 'just now'); assert.equal(v.agoText('2026-10-30 12:00:00', NOW), '3 h ago');
});

test('creation source: canonical keys only, label for the card, createdVia line', () => {
  assert.equal(v.creationSourceOf('Instant Estimator'), 'instant_estimator');
  assert.equal(v.creationSourceOf('Zapier'), 'zapier');
  assert.equal(v.creationSourceOf('mystery'), 'user');
  assert.equal(v.creationSourceOf(null, 'api'), 'api');
  assert.equal(v.createdVia(J(1, { creation_source: 'import', created_at: '2026-10-01 10:00:00' })), 'Created via: Imported, 2026-10-01');
  assert.equal(Object.keys(v.CREATION_SOURCES).length, 8);
});

test('row actions and the delete guard', () => {
  assert.equal(v.deleteGuard({}).ok, true);
  const g = v.deleteGuard({ reports: 1, proposals: 2 });
  assert.equal(g.ok, false); assert.match(g.reason, /1 measurement, 2 proposals/);
  const gp = v.deleteGuard({ paid: 1 });
  assert.equal(gp.ok, false); assert.match(gp.reason, /recorded payments or a paid invoice/); assert.match(gp.reason, /money trail is never lost/);
  const actsPaid = v.rowActions(J(7), { projectId: 3, resources: { paid: 1 } });
  assert.equal(actsPaid.find(a => a.key === 'trash').disabled, true);
  assert.match(actsPaid.find(a => a.key === 'trash').reason, /recorded payments/);
  const acts = v.rowActions(J(7), { projectId: 3, resources: { reports: 1 } });
  assert.deepEqual(acts.map(a => a.key), ['view', 'reassign', 'report', 'proposal', 'trash']);
  assert.equal(acts.find(a => a.key === 'trash').disabled, true);
  assert.match(acts[0].href, /^\/field\/job\?project=3&job=7/);
  assert.deepEqual(v.rowActions(J(7), { projectId: 3, perms: { jobs_edit: false } }).map(a => a.key), ['view']);
});

test('task summary for the card', () => {
  const t = v.taskSummary([{ completed_at: 'x' }, { due_at: '2026-10-01 09:00:00' }, { due_at: '2026-12-01 09:00:00', is_blocking: 1 }, {}], '2026-10-30');
  assert.deepEqual(t, { completed: 1, pending: 3, total: 4, overdue: 1, blocking: 1 });
  assert.equal(v.taskSummaryText(t), '1/4, 1 overdue, 1 blocking');
  assert.equal(v.taskSummaryText({ total: 0 }), '');
});
