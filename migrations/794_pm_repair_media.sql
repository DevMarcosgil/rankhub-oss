-- resumable
-- Normalized private copies only. Files stay outside public assets and Drive.
CREATE TABLE IF NOT EXISTS pm_repair_media (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  unit_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL DEFAULT 0,
  request_id BIGINT NOT NULL,
  work_order_id BIGINT NULL,
  link_id BIGINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  stage VARCHAR(16) NOT NULL,
  storage_key VARCHAR(64) NOT NULL,
  mime VARCHAR(24) NOT NULL,
  source_sha256 CHAR(64) NOT NULL,
  bytes INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY pm_media_once (workspace_id, project_id, request_id, unit_id, lease_id, link_id, stage, source_sha256),
  KEY pm_media_unit (workspace_id, project_id, property_id, unit_id, created_at)
) ENGINE=InnoDB;
