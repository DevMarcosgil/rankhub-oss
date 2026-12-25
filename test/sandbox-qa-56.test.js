import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SANDBOX_COMPANY,
  SANDBOX_CUSTOMER,
  QA_TRADES,
  QA_STAGES,
  buildSandbox56JobsFixture,
  buildSandbox56Csv,
} from '../scripts/seed-sandbox-qa-56.mjs';

test('Sandbox QA fixture generates exactly 56 isolated jobs across 8 trades x 7 stages', () => {
  const jobs = buildSandbox56JobsFixture();
  assert.equal(jobs.length, 56);
  assert.equal(QA_TRADES.length * QA_STAGES.length, 56);
  assert.equal(SANDBOX_COMPANY.outbound_send_enabled, 0);
  assert.equal(SANDBOX_CUSTOMER.email, 'qa-test@example.com');

  // Verify every trade and every stage is represented evenly
  for (const t of QA_TRADES) {
    assert.equal(jobs.filter((j) => j.trade_key === t.key).length, 7);
  }
  for (const s of QA_STAGES) {
    assert.equal(jobs.filter((j) => j.stage === s).length, 8);
  }

  // Verify null-honesty edge cases: 8 unpriced (null) needs_bid jobs + 1 real $0 warranty job
  assert.equal(jobs.filter((j) => j.price_cents === null).length, 8);
  assert.equal(jobs.filter((j) => j.price_cents === 0).length, 1);

  // Verify zero WSG / real-business contamination
  const csv = buildSandbox56Csv();
  assert.equal(csv.trim().split('\n').length, 57); // header + 56 rows
  assert.doesNotMatch(csv, /WSG|WhiteServicesGroup|Acme Roofing/i);
});
