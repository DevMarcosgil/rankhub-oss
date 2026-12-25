import test from 'node:test';
import assert from 'node:assert/strict';

import {
  defaultCanvassingConfig,
  buildLeadPayloadFromPin,
  summarizeCanvassingSession,
} from '../src/field/canvassing-ui.js';
import {
  CLAY_FINAL_20_FEATURES,
  HUMAN_WORKFLOW_HUBS,
  groupClayFeaturesByHub,
} from '../src/ui/clay-final-20.js';
import {
  BEATTYVILLE_FACILITY,
  BEATTYVILLE_BACKLOG_JOBS,
  SUPPORT_DOCUMENT_TEMPLATES,
  computeBacklogTotals,
} from '../src/facility/beattyville-estimates-and-forms.js';
import { mountRankHubBigDeployPacks } from '../src/wire-in/mount-all-packs.js';

test('Field Territory Canvassing stays Ship Dark and hands off to lead/bid spine without invented prices', () => {
  const cfg = defaultCanvassingConfig();
  assert.equal(cfg.enabled, false);

  const lead = buildLeadPayloadFromPin({
    id: 42,
    workspace_id: 1,
    project_id: 2,
    address: '100 Main St, Irvine, KY',
    disposition: 'interested',
  });
  assert.equal(lead.lifecycle_stage, 'lead');
  assert.equal(lead.estimated_value_cents, null);

  const noLead = buildLeadPayloadFromPin({ disposition: 'not_home' });
  assert.equal(noLead, null);

  const summary = summarizeCanvassingSession([
    { disposition: 'not_home' },
    { disposition: 'interested' },
    { disposition: 'estimate_requested' },
  ]);
  assert.equal(summary.totalDoors, 3);
  assert.equal(summary.leadsCreated, 2);
});

test('Clay Final 20 covers exactly 20 features across 5 Human Workflow Hubs and ships dark', () => {
  assert.equal(HUMAN_WORKFLOW_HUBS.length, 5);
  assert.equal(CLAY_FINAL_20_FEATURES.length, 20);
  assert.ok(CLAY_FINAL_20_FEATURES.every((f) => f.shipDark === true));

  const grouped = groupClayFeaturesByHub();
  assert.equal(grouped.length, 5);
  for (const hub of grouped) {
    assert.equal(hub.items.length, 4);
  }
});

test('Beattyville Facility Maintenance respects address, pricing, and card-only guardrails', () => {
  assert.equal(BEATTYVILLE_FACILITY.address, process.env.FACILITY_PILOT_ADDRESS || '');
  assert.equal(BEATTYVILLE_FACILITY.rules.cardOnlyStrict, true);
  assert.equal(BEATTYVILLE_FACILITY.rules.escalationStatus, 'needs_bid');
  assert.equal(SUPPORT_DOCUMENT_TEMPLATES.length, 5);

  const totals = computeBacklogTotals();
  assert.equal(totals.totalJobs, 11);
  assert.equal(totals.pricedCount, 7);
  assert.equal(totals.pendingPricingCount, 4);
  assert.equal(totals.pricedCents, 107832);
  assert.equal(totals.planningAllowanceCents, 87900);

  const pendingJobs = BEATTYVILLE_BACKLOG_JOBS.filter((j) => j.jobId >= 380);
  assert.equal(pendingJobs.length, 4);
  for (const job of pendingJobs) {
    assert.equal(job.materialsTotalCents, null);
    for (const line of job.lines) {
      assert.equal(line.unit_price_cents, null);
    }
  }
});

test('mountRankHubBigDeployPacks registers routes cleanly', () => {
  const routes = [];
  const mockApp = {
    get(p) { routes.push(['GET', p]); },
    post(p) { routes.push(['POST', p]); },
  };
  const res = mountRankHubBigDeployPacks(mockApp);
  assert.equal(res.registered.length, 4);
  assert.equal(routes.length, 4);
});
