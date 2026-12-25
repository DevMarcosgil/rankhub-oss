-- resumable
-- The owner tracks their own determinations. A record is never proof of official approval.
CREATE TABLE IF NOT EXISTS ros_business_licenses (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  template_hash CHAR(64) NULL,
  state CHAR(2) NOT NULL,
  jurisdiction VARCHAR(16) NOT NULL,
  title VARCHAR(140) NOT NULL,
  authority VARCHAR(160) NOT NULL,
  status VARCHAR(16) NOT NULL,
  expires_on DATE NULL,
  reminder_days INT NOT NULL,
  evidence VARCHAR(300) NOT NULL,
  notes TEXT NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  archived_at DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_license_starter (workspace_id, project_id, template_hash),
  KEY ix_license_due (workspace_id, project_id, archived_at, expires_on)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ros_license_history (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  license_id BIGINT NOT NULL,
  actor_id INT NOT NULL,
  action VARCHAR(16) NOT NULL,
  old_expires DATE NULL,
  new_expires DATE NULL,
  status VARCHAR(16) NOT NULL,
  evidence VARCHAR(300) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_license_history (workspace_id, project_id, id),
  KEY ix_license_record (workspace_id, project_id, license_id, id)
) ENGINE=InnoDB;
