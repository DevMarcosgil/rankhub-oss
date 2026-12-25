// test/crm.webinar-tabs.pure.test.js — GHL parity D-A5-110: the webinar list groups Live, On-demand and Recurring, with
// counts for the hover text and quick filters. Pure (no database). Names and dates are fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webinarTab, webinarTabCounts, filterWebinars, WEBINAR_TABS } from '../src/sites/webinar-rules.js';
import { config } from '../src/config.js';

const live = { id: 1, kind: 'live', status: 'active', schedule: { sessions: ['2026-12-01T19:00:00Z'] } };
const recurring = { id: 2, kind: 'live', status: 'draft', schedule: { weekly: { weekday: 2, time: '18:00', tz: 'America/New_York' } } };
const onDemand = { id: 3, kind: 'evergreen', status: 'active', schedule: { slots: ['09:00'], tz: 'UTC' } };
const all = [live, recurring, onDemand];

test('a live webinar with dated sessions is Live; one with a weekly rhythm is Recurring; evergreen is On-demand', () => {
  assert.equal(webinarTab(live), 'live');
  assert.equal(webinarTab(recurring), 'recurring');
  assert.equal(webinarTab(onDemand), 'on_demand');
  assert.deepEqual(WEBINAR_TABS, ['live', 'recurring', 'on_demand']);
});

test('the counts cover every webinar, so the hover text is right for each tab', () => {
  assert.deepEqual(webinarTabCounts(all), { all: 3, live: 1, recurring: 1, on_demand: 1 });
  assert.deepEqual(webinarTabCounts([]), { all: 0, live: 0, recurring: 0, on_demand: 0 });
});

test('a tab filter and a status quick filter combine; unknown values mean no filter', () => {
  assert.deepEqual(filterWebinars(all, 'all', '').map((w) => w.id), [1, 2, 3]);
  assert.deepEqual(filterWebinars(all, 'recurring', '').map((w) => w.id), [2]);
  assert.deepEqual(filterWebinars(all, 'on_demand', 'active').map((w) => w.id), [3]);
  assert.deepEqual(filterWebinars(all, 'live', 'draft').map((w) => w.id), []);
  assert.deepEqual(filterWebinars(all, 'bogus', 'bogus').map((w) => w.id), [1, 2, 3]);
});

test('the tabs are off by default: the flag is config.crm.webinarTabs and defaults to off', () => {
  assert.equal(config.crm.webinarTabs, false, 'CRM_WEBINAR_TABS must default to off');
});
