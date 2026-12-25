-- resumable
-- Manual notes use a random key. CRM sessions have a stable project-scoped
-- key so they cannot be attributed twice. No phone numbers or recording URLs.
CREATE TABLE IF NOT EXISTS pm_leasing_calls (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  application_id BIGINT NOT NULL,
  session_key VARCHAR(64) NOT NULL,
  called_on DATE NOT NULL,
  direction VARCHAR(12) NOT NULL,
  duration_sec INT NOT NULL,
  outcome VARCHAR(24) NOT NULL,
  permission VARCHAR(16) NOT NULL,
  callback_on DATE NULL,
  transcript_sealed MEDIUMTEXT NULL,
  consent_checked TINYINT NOT NULL DEFAULT 0,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY pm_leasing_call_session (workspace_id,project_id,session_key),
  INDEX pm_leasing_call_queue (workspace_id,project_id,property_id,application_id,id)
) ENGINE=InnoDB;
