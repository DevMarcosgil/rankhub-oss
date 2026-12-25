-- resumable
-- Only reviewed fixed-choice observations live here. An import never rewrites
-- a lease or inspection and can link to at most one repair request.
CREATE TABLE IF NOT EXISTS pm_field_notes (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  unit_id BIGINT NOT NULL,
  capture_key CHAR(36) NOT NULL,
  observed_on DATE NOT NULL,
  conditions_json TEXT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  request_id BIGINT NOT NULL DEFAULT 0,
  linked_by INT NULL,
  linked_at DATETIME(3) NULL,
  UNIQUE KEY pm_field_notes_capture (workspace_id,project_id,capture_key),
  INDEX pm_field_notes_unit (workspace_id,project_id,unit_id,observed_on),
  INDEX pm_field_notes_access (workspace_id,project_id,property_id,id)
) ENGINE=InnoDB;
