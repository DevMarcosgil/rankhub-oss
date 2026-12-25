-- resumable
-- Each decision only narrows the existing customer document policy.
-- A new decision supersedes one previous version for the exact lease and file.
CREATE TABLE IF NOT EXISTS pm_lease_document_rules (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  document_id BIGINT NOT NULL,
  previous_id BIGINT NOT NULL DEFAULT 0,
  portal_link_id BIGINT NOT NULL,
  action_name VARCHAR(16) NOT NULL,
  folder_path VARCHAR(96) NOT NULL,
  file_digest CHAR(64) NOT NULL,
  release_on DATE NOT NULL,
  expires_on DATE NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_lease_file_decision (workspace_id, project_id, lease_id, document_id, previous_id),
  INDEX idx_pm_lease_file_view (workspace_id, project_id, lease_id, property_id, id)
) ENGINE=InnoDB;
