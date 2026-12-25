import test from 'node:test';
import assert from 'node:assert/strict';

import { buildTaxPackSummary, formatTaxPackCsv } from '../src/ros/ros-tax-pack-engine.js';
import { buildCompletionRecord } from '../src/ros/ros-completion-cert-engine.js';
import { registerRosAllRoutes } from '../src/ros/index.js';

function createMockFastify() {
  const handlers = new Map();
  return {
    handlers,
    get(path, fn) { handlers.set(`GET ${path}`, fn); },
    post(path, fn) { handlers.set(`POST ${path}`, fn); },
  };
}

test('Year-End CPA Tax Pack scopes strictly to active project, never invents IRS rate, and exports valid CSV', () => {
  const summary = buildTaxPackSummary({
    projectId: 22,
    taxYear: 2026,
    companyName: 'Bluegrass Test Services, LLC',
    paidInvoices: [
      { project_id: 22, paid_at: '2026-04-12', amount_cents: 500000 },
      { project_id: 99, paid_at: '2026-04-12', amount_cents: 999999 }, // other company ignored
    ],
    expenses: [
      { project_id: 22, date: '2026-04-10', amount_cents: 120000 },
    ],
    subPayouts: [
      { project_id: 22, date: '2026-05-01', amount_cents: 80000 },
    ],
    mileageLogs: [
      { project_id: 22, date: '2026-04-11', miles: 100 },
    ],
    mileageRateCents: null,
  });

  assert.equal(summary.ok, true);
  assert.equal(summary.totals.gross_income_display, '$5,000.00');
  assert.equal(summary.totals.total_tracked_expenses_display, '$2,000.00');
  assert.equal(summary.totals.net_before_tax_display, '$3,000.00');
  assert.equal(summary.totals.mileage_deduction_display, 'Set IRS rate in Settings');

  const csv = formatTaxPackCsv(summary);
  assert.match(csv, /"Bluegrass Test Services, LLC"/);
  assert.match(csv, /"\$5,000\.00"/);
});

test('Job Completion Record blocks unfinished jobs and never invents warranty terms', () => {
  const blocked = buildCompletionRecord({
    projectId: 22,
    company: { name: 'Bluegrass Test Services LLC' },
    job: { id: 10, stage: 'needs_bid', title: 'Roof Repair' },
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /Done or Paid/);

  const noWarranty = buildCompletionRecord({
    projectId: 22,
    company: { name: 'Bluegrass Test Services LLC', phone: '606-555-0100' },
    job: { id: 10, stage: 'paid', job_code: 'JOB-10', title: 'Gutter Replacement' },
    customer: { name: 'Jane Doe', address: '100 Main St' },
    completedItems: ['Replaced 80ft seamless gutters', 'Cleaned up job site'],
  });
  assert.equal(noWarranty.ok, true);
  assert.equal(noWarranty.has_warranty_terms, false);
  assert.equal(noWarranty.warranty_terms, '');
});

test('Master registerRosAllRoutes mounts all API and native page routes when enabled', () => {
  const off = registerRosAllRoutes(createMockFastify(), { enabled: false });
  assert.equal(off.mounted, false);
  assert.equal(off.routes.length, 0);

  const app = createMockFastify();
  const on = registerRosAllRoutes(app, { enabled: true });
  assert.equal(on.mounted, true);
  // The merged suite mounts 143 base routes (142 + POST /ros/estimates/start),
  // including 53 native GET pages, plus the staging routes listed below.
  const added = [
    'POST /ros/jobs/:id/invoice/start',
    'POST /ros/estimates/instant/:id/status',
    'GET /ros/capture/gallery',
    'GET /ros/work-log',
    'GET /ros/jobs/:id/brief',
    'POST /ros/jobs/:id/brief',
    'GET /ros/grow/board',
    'POST /ros/grow/board',
    'GET /ros/grow/board/calendar.ics',
    'POST /ros/grow/board/items',
    'POST /ros/grow/board/items/:id',
    'GET /ros/grow/licenses',
    'POST /ros/grow/licenses',
    'GET /ros/grow/licenses/calendar.ics',
    'GET /ros/grow/licenses/register.csv',
    'GET /ros/grow/report',
    'GET /ros/grow/market',
    'POST /ros/grow/market',
    'GET /ros/tasks',
    'POST /ros/tasks',
    'GET /ros/tasks/:id',
    'POST /ros/tasks/:id',
    'GET /ros/tasks-deleted',
  ];
  const nativeGet = route => route.startsWith('GET /ros/');
  for (const route of added) assert.ok(app.handlers.has(route), route);
  assert.equal(on.routes.length, 143 + added.length);

  assert.deepEqual([...app.handlers.keys()].sort(), [...on.routes].sort());
  assert.equal(on.routes.filter(nativeGet).length, 53 + added.filter(nativeGet).length);
  assert.ok(app.handlers.has('GET /ros/service-plans'));
  for (const path of ['customers/:id', 'pipeline', 'messages', 'estimates', 'approvals', 'money/eod', 'money/1099', 'money/tax-pack']) {
    assert.ok(app.handlers.has('GET /ros/' + path), path);
  }
  assert.ok(app.handlers.has('POST /api/ros/v2/jobs/:id/status'));
  assert.ok(app.handlers.has('GET /api/ros/v1/money/tax-pack.csv'));
  assert.ok(app.handlers.has('GET /api/ros/v1/jobs/:id/completion-record'));
  assert.ok(app.handlers.has('POST /api/ros/v1/audit/markup'));
  assert.ok(app.handlers.has('GET /ros/jobs/:id/hub'));
  assert.ok(app.handlers.has('GET /ros/capture/drafts'));
  assert.ok(app.handlers.has('GET /ros/money/subcontractors'));
  assert.ok(app.handlers.has('GET /ros/money/books'));
  assert.ok(app.handlers.has('GET /ros/customers/new'));
  assert.ok(app.handlers.has('GET /ros/schedule/assign'));
  assert.ok(app.handlers.has('GET /ros/settings/company'));
  assert.ok(app.handlers.has('GET /ros/apps'));
});
