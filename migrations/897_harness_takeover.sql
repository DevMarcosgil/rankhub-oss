-- Harness Take Over / Hand Back Named Run Control (migration 897):
-- Adds explicit owner takeover state, human operator attribution, timestamp, note,
-- and post-handback approval gate to harness_delegated_runs. Additive and idempotent.
ALTER TABLE harness_delegated_runs
  ADD COLUMN IF NOT EXISTS takeover_state VARCHAR(24) NULL,
  ADD COLUMN IF NOT EXISTS takeover_by_user_id INT NULL,
  ADD COLUMN IF NOT EXISTS takeover_at DATETIME(3) NULL,
  ADD COLUMN IF NOT EXISTS takeover_note VARCHAR(1000) NULL,
  ADD COLUMN IF NOT EXISTS handback_gate VARCHAR(24) NULL;
