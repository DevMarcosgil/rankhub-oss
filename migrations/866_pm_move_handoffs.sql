-- resumable
-- Handover and disposition records are append-only. Corrections retain the preceding record.
CREATE TABLE IF NOT EXISTS pm_move_handoffs (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  turnover_id BIGINT NOT NULL,
  inspection_id BIGINT NOT NULL,
  inspection_revision INT NOT NULL,
  possession_on DATE NOT NULL,
  key_status VARCHAR(16) NOT NULL,
  proof VARCHAR(120) NOT NULL,
  review_due DATE NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX pm_handoffs_latest (workspace_id,project_id,property_id,lease_id,id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS pm_move_dispositions (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  handoff_id BIGINT NOT NULL,
  source_hash CHAR(64) NOT NULL,
  snapshot_json LONGTEXT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX pm_dispositions_latest (workspace_id,project_id,property_id,lease_id,id)
) ENGINE=InnoDB;
-- This is a staff record of separate settlement documentation, never a funds transfer.
CREATE TABLE IF NOT EXISTS pm_move_remittances (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  disposition_id BIGINT NOT NULL,
  amount_cents BIGINT NOT NULL,
  paid_on DATE NOT NULL,
  evidence_ref VARCHAR(120) NOT NULL,
  delivery_ref VARCHAR(120) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY pm_remittance_once (workspace_id,project_id,disposition_id),
  UNIQUE KEY pm_remittance_reference (workspace_id,project_id,evidence_ref),
  UNIQUE KEY pm_remittance_delivery (workspace_id,project_id,delivery_ref)
) ENGINE=InnoDB;
