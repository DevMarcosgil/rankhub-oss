-- 907_harness_field_captures.sql (HARNESS_FIELD_CAPTURE, Stage 6). Additive only.
-- The offline field-capture ledger: one row per capture a crew device syncs
-- through harness/field-capture, keyed by the device's client_uuid. The row
-- is the exactly-once record — a replayed sync returns the stored receipt
-- instead of applying twice — and the audit trail for what arrived from the
-- field, when it was captured, and what it became (photo id / job id).
CREATE TABLE IF NOT EXISTS harness_field_captures (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  client_uuid CHAR(36) NOT NULL,
  kind VARCHAR(20) NOT NULL,
  job_id BIGINT NULL,
  captured_at DATETIME(3) NULL,
  receipt_json JSON NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_hfc_uuid (workspace_id, client_uuid),
  INDEX idx_hfc_scope (workspace_id, project_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
