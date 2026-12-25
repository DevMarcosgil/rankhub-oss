-- resumable
-- External filing milestones only. No identifiers, uploads or provider calls.
-- One successor per version prevents duplicate reviews on concurrent tabs.
CREATE TABLE IF NOT EXISTS pm_year_end_reviews (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  report_year SMALLINT NOT NULL,
  recipient_key VARCHAR(48) NOT NULL,
  previous_id BIGINT NOT NULL DEFAULT 0,
  state VARCHAR(20) NOT NULL,
  form_kind VARCHAR(20) NOT NULL,
  amount_cents BIGINT NOT NULL,
  office_reference VARCHAR(36) NOT NULL,
  source_digest CHAR(64) NOT NULL,
  evidence_json LONGTEXT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_year_end_version (workspace_id, project_id, report_year, recipient_key, previous_id),
  INDEX idx_pm_year_end_history (workspace_id, project_id, report_year, id)
) ENGINE=InnoDB;
