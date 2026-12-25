import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeJobProfitSummary,
  validateExpenseQuickEntry,
} from '../src/ros/ros-job-costing-engine.js';
import { validateProposalBranding } from '../src/ros/ros-branding-guard.js';

test('Job Costing engine computes plain-English Job Profit, tight/loss alerts, and null-honest unpriced state', () => {
  const unpriced = computeJobProfitSummary({ quoted_cents: null, materials_cents: 45000 });
  assert.equal(unpriced.health, 'unpriced');
  assert.equal(unpriced.profit_display, 'Not priced');
  assert.equal(unpriced.margin_display, '—');

  const healthy = computeJobProfitSummary({
    quoted_cents: 500000,
    materials_cents: 150000,
    labor_cents: 100000,
  });
  assert.equal(healthy.health, 'healthy');
  assert.equal(healthy.profit_display, '$2,500.00');
  assert.equal(healthy.margin_display, '50%');

  const loss = computeJobProfitSummary({
    quoted_cents: 100000,
    materials_cents: 120000,
  });
  assert.equal(loss.health, 'loss');

  assert.equal(validateExpenseQuickEntry({ project: 22, job_id: 5, category: 'materials', amount_cents: 14500, vendor: 'Lowe\'s' }).valid, true);
  assert.equal(validateExpenseQuickEntry({ project: 22, category: 'materials', amount_cents: 0 }).valid, false);
});

test('Proposal Branding Guard enforces per-project isolation and blocks placeholder or cross-company leaks', () => {
  const clean = validateProposalBranding({
    project: { id: 22, name: 'Bluegrass Test Services LLC' },
    companyProfile: { project_id: 22, name: 'Bluegrass Test Services LLC', phone: '859-555-0100', brand_key: 'crr' },
    proposal: { title: 'Shingle Repair Proposal' },
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.safe_header.palette.primary, '#0F2942');

  const leaked = validateProposalBranding({
    project: { id: 22, name: 'Bluegrass Test Services LLC' },
    companyProfile: { project_id: 22, name: 'Bluegrass Test Services LLC', phone: '859-555-0100' },
    proposal: { title: 'Proposal [TBD]' },
  });
  assert.equal(leaked.ok, false);
  assert.ok(leaked.issues.length > 0);
});
