// Pure tests for src/field/lead-sources.js and the board's Unassigned filter (Roofr L5 RX-w1-17). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as ls from '../src/field/lead-sources.js';
import * as bv from '../src/field/board-view.js';

test('the standard list has 14 distinct names that fit a lead-source row', () => {
  assert.equal(ls.STANDARD_SOURCES.length, 14);
  assert.equal(new Set(ls.STANDARD_SOURCES.map(s => s.toLowerCase())).size, 14);
  for (const s of ls.STANDARD_SOURCES) assert.ok(s.length >= 1 && s.length <= 60, s);
  for (const s of ['Referral', 'Website', 'Google', 'Facebook', 'Door knocking', 'Yard sign', 'Repeat customer', 'Insurance', 'Home show', 'Angi', 'Nextdoor', 'Yelp', 'Other', 'Unknown']) assert.ok(ls.STANDARD_SOURCES.includes(s), s);
});

test('mergeOptions: the list first and in its spelling, job values after, one entry per name, blanks dropped', () => {
  assert.deepEqual(ls.mergeOptions(['Referral', 'Website'], ['website', 'Neighbor', ' ', '', 'referral', 'Billboard']), ['Referral', 'Website', 'Billboard', 'Neighbor']);
  assert.deepEqual(ls.mergeOptions([], []), []);
  assert.deepEqual(ls.mergeOptions([], ['Zed', 'Alpha']), ['Alpha', 'Zed']);
});

test('manageHref points at the CRM lead-source panel for a numeric project only', () => {
  assert.equal(ls.manageHref(42), '/crm/contacts?project=42&open=sources');
  assert.equal(ls.manageHref('7; <script>'), '', 'never carries typed text into the link');
  assert.equal(ls.manageHref(0), '');
});

test('board filter: Unassigned keeps jobs with no lead source, a source keeps only that source', () => {
  const jobs = [{ id: 1, lead_source: '' }, { id: 2, lead_source: null }, { id: 3, lead_source: '   ' }, { id: 4, lead_source: 'Referral' }, { id: 5, lead_source: 'Neighbor' }];
  assert.deepEqual(bv.filterJobs(jobs, { lead_source: bv.UNASSIGNED }).map(j => j.id), [1, 2, 3]);
  assert.deepEqual(bv.filterJobs(jobs, { lead_source: 'referral' }).map(j => j.id), [4]);
  assert.deepEqual(bv.filterJobs(jobs, { lead_source: 'Neighbor' }).map(j => j.id), [5], 'a value that is not on the managed list still filters');
  assert.equal(bv.parseViewState({ lead_source: bv.UNASSIGNED }).lead_source, bv.UNASSIGNED);
  assert.match(bv.viewSummary({ lead_source: bv.UNASSIGNED }), /Unassigned/);
});
