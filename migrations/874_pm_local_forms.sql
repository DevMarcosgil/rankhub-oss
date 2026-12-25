-- resumable
-- Reusable text only. A replacement closes its predecessor but preserves the reviewed copy.
CREATE TABLE IF NOT EXISTS pm_local_forms (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  series_hash CHAR(64) NOT NULL,
  version INT NOT NULL,
  active_slot TINYINT NULL DEFAULT 1,
  kind VARCHAR(16) NOT NULL,
  title VARCHAR(90) NOT NULL,
  state CHAR(2) NOT NULL,
  city VARCHAR(80) NOT NULL,
  starts_on DATE NOT NULL,
  through_on DATE NOT NULL,
  source VARCHAR(180) NOT NULL,
  body MEDIUMTEXT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  retired_at DATETIME(3) NULL,
  retired_by INT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_form_version (workspace_id,project_id,series_hash,version),
  UNIQUE KEY pm_form_current (workspace_id,project_id,series_hash,active_slot),
  KEY pm_form_lookup (workspace_id,project_id,state,active_slot,through_on)
) ENGINE=InnoDB;
