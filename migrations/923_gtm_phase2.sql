-- GTM Executors Phase 2 (Dec 23, 2026): Foundation Probes + Measurement
-- Verdicts. The campaign's north-star target for the positive-reply rate
-- (a fraction: 0.05 = 5%) lives on the campaign record so the measurement
-- runner compares against the owner's own number, not a code constant.
-- Probe results and verdict proposals ride gtm_runner_runs.detail
-- (migration 922) — no new tables. Additive + idempotent.
ALTER TABLE gtm_campaigns ADD COLUMN IF NOT EXISTS reply_rate_target DECIMAL(6,4) NULL;
