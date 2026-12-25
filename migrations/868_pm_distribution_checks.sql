-- resumable
-- Append-only decisions about existing evidence. Amounts are never posted here.
-- The previous id serializes the audit chain for one approved statement.
CREATE TABLE IF NOT EXISTS pm_distribution_checks (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  statement_id BIGINT NOT NULL,
  previous_id BIGINT NOT NULL DEFAULT 0,
  action_name VARCHAR(20) NOT NULL,
  target_key VARCHAR(40) NOT NULL DEFAULT '',
  allocation_id BIGINT NOT NULL DEFAULT 0,
  reversal_of BIGINT NOT NULL DEFAULT 0,
  snapshot_json LONGTEXT NOT NULL,
  reference_text VARCHAR(200) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_distribution_check (workspace_id, project_id, property_id, statement_id, previous_id),
  INDEX idx_pm_distribution_check_history (workspace_id, project_id, property_id, statement_id, id),
  INDEX idx_pm_distribution_check_source (workspace_id, project_id, property_id, allocation_id, reversal_of)
) ENGINE=InnoDB;
