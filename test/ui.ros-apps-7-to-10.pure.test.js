import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildMoneyHubViewModel,
  validateRecordPaymentPayload,
} from '../src/ros/ros-money-engine.js';
import { buildGrowHubViewModel } from '../src/ros/ros-grow-engine.js';
import { buildAskSearchViewModel } from '../src/ros/ros-ask-engine.js';
import { buildSettingsAdminViewModel } from '../src/ros/ros-settings-engine.js';

test('Money Hub collapses to 4 tabs, retires red Books theme, and validates Record Payment', () => {
  const vm = buildMoneyHubViewModel({
    projectId: 22,
    invoices: [
      { id: 50, project_id: 22, status: 'sent', balance_cents: 120000, customer_name: 'Sam' },
      { id: 51, project_id: 22, status: 'draft', balance_cents: 50000, customer_name: 'Draft' },
    ],
    payments: [{ id: 1, project_id: 22, amount_cents: 250000 }],
    expenses: [{ id: 2, project_id: 22, amount_cents: 90000 }],
    hasAccounts: false,
  });

  assert.equal(vm.tabs.length, 4);
  assert.equal(vm.uses_red_books_theme, false);
  assert.equal(vm.kpis.find((k) => k.id === 'unpaid').value, '$1,200.00');
  assert.equal(vm.kpis.find((k) => k.id === 'profit').value, '$1,600.00');
  assert.equal(vm.start_my_books.needs_setup, true);

  assert.equal(validateRecordPaymentPayload({ invoice_id: 50, project: 22, amount_cents: 120000, method: 'check' }).valid, true);
  assert.equal(validateRecordPaymentPayload({ invoice_id: 50, project: 22, amount_cents: 0, method: 'check' }).valid, false);
});

test('Grow Hub collapses to 3 primary doors + 1 collapsed Advanced Research Desk with jargon translated', () => {
  const vm = buildGrowHubViewModel({
    projectId: 22,
    advancedTools: [
      { title: 'SERP Checker', href: '/seo/serp' },
      { title: 'PLA Research', href: '/seo/pla' },
    ],
  });
  assert.equal(vm.primary_doors.length, 3);
  assert.equal(vm.advanced_desk.collapsed_by_default, true);
  assert.equal(vm.advanced_desk.tools[0].title, 'Google Search Check');
  assert.equal(vm.advanced_desk.tools[1].title, 'Google Ads Check');
});

test('Ask Search matches unpaid invoices on "who owes me" and respects project scoping', () => {
  const vm = buildAskSearchViewModel({
    projectId: 22,
    query: 'who owes me',
    invoices: [
      { id: 1, project_id: 22, customer_name: 'Jane Doe', status: 'sent', balance_cents: 45000 },
      { id: 2, project_id: 1, customer_name: 'Other Project', status: 'sent', balance_cents: 99000 },
    ],
  });
  assert.equal(vm.results.invoices.length, 1);
  assert.equal(vm.results.invoices[0].label, 'Jane Doe');
  assert.equal(vm.results.invoices[0].amount_display, '$450.00');
});

test('Settings & Admin organizes into 6 clean groups with per-project company settings link', () => {
  const vm = buildSettingsAdminViewModel({
    project: { id: 22, name: 'Bluegrass Test Services LLC' },
    projects: [{ id: 22, name: 'Bluegrass Test Services LLC' }],
  });
  assert.equal(vm.title, 'Settings & Admin');
  assert.equal(vm.groups.length, 6);
  assert.equal(vm.company_settings_href, '/settings/company?project=22');
});
