-- resumable
CREATE TABLE IF NOT EXISTS pm_event_subscriptions (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  endpoint_id BIGINT NOT NULL,
  endpoint_hash CHAR(64) NOT NULL,
  event_name VARCHAR(80) NOT NULL,
  approved_by INT NOT NULL,
  approved_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  active_slot BIGINT NOT NULL DEFAULT 0,
  revoked_at DATETIME(3) DEFAULT NULL,
  revoked_by INT DEFAULT NULL,
  UNIQUE KEY pm_subscription (workspace_id,project_id,event_name,endpoint_id,active_slot)
) ENGINE=InnoDB;
