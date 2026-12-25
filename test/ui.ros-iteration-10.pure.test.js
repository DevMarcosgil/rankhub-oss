import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildWeatherDelayBatch,
  validateWeatherDelayPayload,
} from '../src/ros/ros-weather-reschedule-engine.js';
import {
  buildSubcontractor1099ViewModel,
  validateSubcontractorPayoutPayload,
} from '../src/ros/ros-subcontractor-engine.js';
import { buildCustomerPortalViewModel } from '../src/ros/ros-customer-portal-engine.js';

test('Weather-Delay engine validates date shift and builds project-scoped homeowner SMS batch', () => {
  assert.equal(validateWeatherDelayPayload({ project: 22, from_date: '2026-12-12', to_date: '2026-12-14' }).valid, true);
  assert.equal(validateWeatherDelayPayload({ project: 22, from_date: '2026-12-12', to_date: '2026-12-12' }).valid, false);

  const batch = buildWeatherDelayBatch({
    projectId: 22,
    fromDate: '2026-12-12',
    toDate: '2026-12-14',
    companyName: 'Bluegrass Test Services LLC',
    events: [
      { id: 1, project_id: 22, date: '2026-12-12', customer_name: 'Jane Doe', phone: '859-555-0101' },
      { id: 2, project_id: 1, date: '2026-12-12', customer_name: 'Other Project', phone: '859-555-0199' },
    ],
  });
  assert.equal(batch.affected_count, 1);
  assert.match(batch.items[0].sms_text, /Hi Jane/);
  assert.match(batch.items[0].sms_text, /2026-12-14/);
});

test('Subcontractor 1099 tracker flags >= $600 missing W-9 contractors and validates payouts', () => {
  const vm = buildSubcontractor1099ViewModel({
    projectId: 22,
    vendors: [
      { id: 1, project_id: 22, name: 'Joe Crew', has_w9: false },
      { id: 2, project_id: 22, name: 'Small Helper', has_w9: false },
    ],
    payouts: [
      { vendor_id: 1, project_id: 22, amount_cents: 80000 },
      { vendor_id: 2, project_id: 22, amount_cents: 25000 },
    ],
  });
  assert.equal(vm.missing_w9_count, 1);
  assert.equal(vm.cards[0].needs_1099, true);
  assert.equal(vm.cards[1].needs_1099, false);
  assert.equal(validateSubcontractorPayoutPayload({ project: 22, vendor_id: 1, amount_cents: 40000, method: 'check' }).valid, true);
});

test('Homeowner Live Job Status Portal maps stages cleanly and never exposes internal profit/costs', () => {
  const portal = buildCustomerPortalViewModel({
    project: { id: 22, name: 'Bluegrass Test Services LLC' },
    companyProfile: { project_id: 22, name: 'Bluegrass Test Services LLC', phone: '859-555-0100' },
    customer: { name: 'Jane Doe' },
    job: { id: 44, title: 'Shingle Repair', stage: 'scheduled', scheduled_date: '2026-12-14', internal_profit_cents: 99999 },
    invoices: [{ status: 'sent', balance_cents: 45000 }],
  });
  assert.equal(portal.active_step, 'scheduled');
  assert.equal(portal.balance_due_display, '$450.00');
  assert.equal('internal_profit_cents' in portal, false);
});
