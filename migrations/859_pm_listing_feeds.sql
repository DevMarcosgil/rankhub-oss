-- resumable
CREATE TABLE IF NOT EXISTS pm_listing_feeds (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  unit_id BIGINT NOT NULL,
  unit_revision INT NOT NULL,
  channel VARCHAR(60) NOT NULL,
  headline VARCHAR(120) NOT NULL,
  description VARCHAR(1200) NOT NULL,
  approved_rent BIGINT NOT NULL,
  approved_by INT NOT NULL,
  approved_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  revoked_at DATETIME(3) DEFAULT NULL,
  revoked_by INT DEFAULT NULL,
  token_hash CHAR(64) NOT NULL,
  token_sealed TEXT NOT NULL,
  active_slot BIGINT NOT NULL DEFAULT 0,
  UNIQUE KEY pm_listing_token (token_hash),
  UNIQUE KEY pm_listing_channel (workspace_id,project_id,unit_id,channel,active_slot),
  INDEX pm_listing_property (workspace_id,project_id,property_id,expires_at)
) ENGINE=InnoDB;
