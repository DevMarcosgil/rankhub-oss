-- 842_harness_approvals.sql (Harness Wave 3 — Policy Engine + Owner Approval Queue, 2026-12-15)
-- resumable
-- Migration number: 842. The spec's 814 was taken by citation_targets; the live tree's highest
-- migration at build time was 841 (estimator_event_payload), so W3 takes 842 — stated in the
-- wave report per repo rule 11. (The policy RECORD itself needs no migration: it is versioned
-- JSON on workspaces.settings, per spec §3.3.)
-- harness_approvals: the owner approval queue. A Tier 3 call (irreversible, external-facing,
--   financial, access-changing, record-erasing, or above-threshold) never executes on the
--   model's say-so: the gateway stores the full call payload here with the requesting
--   key/agent identity, the tier and reason it queued, the policy version + hash it queued
--   under, the run envelope, the evidence facts the owner decides on, and an expiry.
--   Unanswered approvals expire without acting. Owner approval executes the stored call
--   through the same dispatch exactly once (the status claim is the lock).
-- harness_run_envelopes: per-run budget envelopes for session-labelled API runs and Flows —
--   max calls / wall-clock / tokens / cumulative money, enforced by the gateway outside the
--   model. Exhaustion stops the run; an envelope never raises its own ceiling.
-- Every statement is CREATE TABLE IF NOT EXISTS / additive, so a replay is a no-op.
CREATE TABLE IF NOT EXISTS harness_approvals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  tool VARCHAR(120) NOT NULL DEFAULT '',
  action VARCHAR(120) NULL,
  entity_ref VARCHAR(120) NULL,
  payload_json JSON NULL,
  requester_json JSON NULL,
  tier TINYINT NOT NULL DEFAULT 3,
  reason VARCHAR(500) NOT NULL DEFAULT '',
  facts_json JSON NULL,
  policy_version INT NOT NULL DEFAULT 1,
  policy_hash CHAR(64) NOT NULL DEFAULT '',
  envelope_id BIGINT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  decision_json JSON NULL,
  result_json JSON NULL,
  expires_at DATETIME(3) NOT NULL,
  decided_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_harness_approvals_queue (workspace_id, status, id),
  INDEX idx_harness_approvals_project (workspace_id, project_id, id),
  INDEX idx_harness_approvals_entity (workspace_id, entity_ref)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS harness_run_envelopes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  label VARCHAR(120) NOT NULL,
  role_id VARCHAR(80) NULL,
  max_calls INT NULL,
  max_wall_ms BIGINT NULL,
  max_tokens BIGINT NULL,
  max_cost_usd DECIMAL(12,4) NULL,
  calls_used INT NOT NULL DEFAULT 0,
  tokens_used BIGINT NOT NULL DEFAULT 0,
  cost_used DECIMAL(12,4) NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  exhausted_reason VARCHAR(300) NOT NULL DEFAULT '',
  created_by_json JSON NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_harness_envelope_label (workspace_id, label),
  INDEX idx_harness_envelope_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;
