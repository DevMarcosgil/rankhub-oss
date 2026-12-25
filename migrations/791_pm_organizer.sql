-- resumable
-- Business-level field definitions. Values are always assigned to one property and record.
CREATE TABLE IF NOT EXISTS pm_custom_fields (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  record_type VARCHAR(12) NOT NULL,
  kind VARCHAR(12) NOT NULL,
  label VARCHAR(64) NOT NULL,
  options_json TEXT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  UNIQUE KEY pm_custom_label (workspace_id,project_id,record_type,label)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_custom_values (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  record_id BIGINT NOT NULL,
  field_id BIGINT NOT NULL,
  text_value VARCHAR(500) NOT NULL,
  date_value DATE NULL,
  revision INT NOT NULL DEFAULT 1,
  updated_by INT NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY pm_custom_value (workspace_id,project_id,property_id,record_id,field_id),
  KEY pm_custom_calendar (workspace_id,project_id,property_id,date_value)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_calendar_tasks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  title VARCHAR(150) NOT NULL,
  due_on DATE NOT NULL,
  claimed_by INT NULL,
  completed_at DATETIME(3) NULL,
  completed_by INT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revision INT NOT NULL DEFAULT 1,
  KEY pm_task_calendar (workspace_id,project_id,property_id,due_on)
) ENGINE=InnoDB;
