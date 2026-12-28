-- G-07 Review velocity engine (2026-12-27): per-project velocity settings on the existing review
-- settings row, the job an automated ask belongs to, and the threshold-alert ledger.
-- Additive and idempotent; MariaDB 10.11 compatible (no generated columns, no functional indexes).
ALTER TABLE crm_review_settings ADD COLUMN IF NOT EXISTS velocity_auto_ask TINYINT NOT NULL DEFAULT 1;
ALTER TABLE crm_review_settings ADD COLUMN IF NOT EXISTS velocity_alert_threshold DECIMAL(3,2) NOT NULL DEFAULT 4.50;
ALTER TABLE crm_review_settings ADD COLUMN IF NOT EXISTS velocity_min_reviews INT NOT NULL DEFAULT 5;

ALTER TABLE crm_review_requests ADD COLUMN IF NOT EXISTS field_job_id BIGINT NULL;
ALTER TABLE crm_review_requests ADD INDEX IF NOT EXISTS idx_crm_review_req_job (workspace_id, project_id, field_job_id);

-- One row per alert episode. dedupe_key is '<kind>:<YYYY-MM>' so a rating that stays under the
-- threshold re-alerts monthly, never daily; status flips to 'resolved' when the average recovers.
CREATE TABLE IF NOT EXISTS crm_review_velocity_alerts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL DEFAULT 'rating_below',
  average DECIMAL(3,2) NULL,
  review_count INT NOT NULL DEFAULT 0,
  threshold DECIMAL(3,2) NOT NULL DEFAULT 4.50,
  dedupe_key VARCHAR(40) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'open',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  resolved_at DATETIME(3) NULL,
  UNIQUE KEY uq_crm_velocity_alert (workspace_id, project_id, dedupe_key),
  INDEX idx_crm_velocity_alert_open (workspace_id, project_id, status)
);
