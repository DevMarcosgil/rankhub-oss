CREATE TABLE IF NOT EXISTS va_offline_sync_receipts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  client_uuid VARCHAR(64) NOT NULL,
  entity_type VARCHAR(32) NOT NULL,
  operation VARCHAR(24) NOT NULL,
  tombstoned TINYINT(1) NOT NULL DEFAULT 0,
  server_version INT NOT NULL DEFAULT 1,
  applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_sync_ws_uuid (workspace_id, client_uuid)
) ENGINE=InnoDB;
