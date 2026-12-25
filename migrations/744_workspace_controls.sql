-- resumable
-- App overrides are a temporary layer on top of billing. Never modify provider rows.
CREATE TABLE IF NOT EXISTS platform_app_overrides (
  workspace_id INT NOT NULL,
  app VARCHAR(32) NOT NULL,
  decision VARCHAR(8) NOT NULL,
  expires_at DATETIME(3) NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  PRIMARY KEY (workspace_id, app)
) ENGINE=InnoDB;

-- Only the operator's home workspace owns this log. No search terms or customer details.
CREATE TABLE IF NOT EXISTS platform_access_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  actor_id INT NOT NULL,
  target_workspace_id INT NULL,
  action VARCHAR(16) NOT NULL,
  app VARCHAR(32) NULL,
  previous_decision VARCHAR(8) NULL,
  expires_at DATETIME(3) NULL,
  reason VARCHAR(160) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_platform_history (workspace_id, id),
  KEY idx_platform_target (workspace_id, target_workspace_id, id)
) ENGINE=InnoDB;

-- Workspace limits apply before the existing per-project release and staging checks.
CREATE TABLE IF NOT EXISTS launch_workspace_flags (
  workspace_id INT NOT NULL,
  flag_key VARCHAR(64) NOT NULL,
  is_enabled TINYINT(1) NOT NULL,
  PRIMARY KEY (workspace_id, flag_key)
) ENGINE=InnoDB;
