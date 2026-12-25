-- resumable
-- Roofr parity lane 3 (2026-10-17): the Instant Estimator. A public page /estimate/<token> where a homeowner types an
-- address and contact details. The lead always lands in the CRM (source "instant estimator") and a Field job card is made.
-- A price range is shown ONLY when all three hold (src/field/estimator.js): the workspace has a passing accuracy gate
-- (at least 4 field_measures with accuracy='verified'), the owner typed a price for that material and slope band, and a
-- drawn roof area exists for the address. NOTHING IS SEEDED: field_estimator_prices starts empty and no default price
-- lives in the code or in this file.
--   field_estimators             one row per link. Only the SHA-256 of the token is stored (like migration 253); token_hint
--                                is its last 6 characters for the owner's list. active=0 turns the link off.
--   field_estimator_prices       the owner's own price per roofing square, in integer cents, as a low and a high end, for
--                                one material and one slope band. One row per project, material and band.
--   field_estimator_submissions  one row per homeowner submission: the idempotency key, the contact, deal and job made, and
--                                what was shown (the range in cents, or why it stayed locked).
CREATE TABLE IF NOT EXISTS field_estimators (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_hint CHAR(6) NOT NULL,
  lead_source VARCHAR(40) NOT NULL DEFAULT 'instant estimator',
  questions JSON NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_estimators_hash (token_hash),
  INDEX idx_field_estimators_scope (workspace_id, project_id, active)
);

CREATE TABLE IF NOT EXISTS field_estimator_prices (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  material VARCHAR(16) NOT NULL,
  pitch_band VARCHAR(8) NOT NULL,
  low_cents_per_sq BIGINT NOT NULL,
  high_cents_per_sq BIGINT NOT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_estimator_prices (project_id, material, pitch_band),
  INDEX idx_field_estimator_prices_scope (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS field_estimator_submissions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  estimator_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  request_key CHAR(36) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  contact_id BIGINT NULL,
  opportunity_id BIGINT NULL,
  job_id BIGINT NULL,
  material VARCHAR(16) NOT NULL DEFAULT '',
  pitch_band VARCHAR(8) NOT NULL DEFAULT '',
  shown_low_cents BIGINT NULL,
  shown_high_cents BIGINT NULL,
  locked_reason VARCHAR(24) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_estimator_sub_key (estimator_id, request_key),
  INDEX idx_field_estimator_sub_scope (workspace_id, project_id, created_at)
);
