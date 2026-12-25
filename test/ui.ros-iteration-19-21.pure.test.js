import test from 'node:test';
import assert from 'node:assert/strict';

import { buildMorningDispatchSheet } from '../src/ros/ros-dispatch-sheet-engine.js';
import { computeInsuranceClaimSummary } from '../src/ros/ros-insurance-helper-engine.js';
import { registerRosAllRoutes } from '../src/ros/index.js';

function createMockFastify() {
  const handlers = new Map();
  return {
    handlers,
    get(path, fn) { handlers.set(`GET ${path}`, fn); },
    post(path, fn) { handlers.set(`POST ${path}`, fn); },
  };
}

test('Morning Dispatch Sheet orders stops by time and generates Maps + On-My-Way SMS', () => {
  const sheet = buildMorningDispatchSheet({
    projectId: 22,
    date: '2026-12-11',
    companyName: 'Bluegrass Test Services LLC',
    events: [
      { id: 2, project_id: 22, date: '2026-12-11', start_time: '13:00', customer_name: 'Bob', address: '200 Oak St' },
      { id: 1, project_id: 22, date: '2026-12-11', start_time: '08:30', customer_name: 'Jane', address: '100 Main St' },
    ],
  });
  assert.equal(sheet.stop_count, 2);
  assert.equal(sheet.stops[0].customer_name, 'Jane');
  assert.match(sheet.stops[0].on_my_way_sms, /Hi Jane/);
  assert.match(sheet.stops[0].maps_href, /maps\.google\.com/);
});

test('Insurance Claim Helper computes plain-English depreciation and first check without inventing numbers', () => {
  const s = computeInsuranceClaimSummary({
    rcv_cents: 1200000,
    acv_cents: 900000,
    deductible_cents: 100000,
  });
  assert.equal(s.full_replacement_value_display, '$12,000.00');
  assert.equal(s.recoverable_depreciation_display, '$3,000.00');
  assert.equal(s.estimated_first_check_display, '$8,000.00');
});

test('Master registerRosAllRoutes mounts >= 54 Ship-Dark routes and exposes manifest', async () => {
  const app = createMockFastify();
  const res = registerRosAllRoutes(app, { enabled: true });
  assert.equal(res.mounted, true);
  assert.ok(res.routes.length >= 54, `Expected >= 54 routes, got ${res.routes.length}`);
  const manifest = await app.handlers.get('GET /api/ros/v2/manifest')();
  assert.equal(manifest.version, 'v10');
  assert.equal(manifest.total_routes, 54);
});
