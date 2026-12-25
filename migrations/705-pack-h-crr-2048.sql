CREATE TABLE IF NOT EXISTS va_crr_storm_receipts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  property_id BIGINT UNSIGNED NOT NULL,
  storm_event_key VARCHAR(96) NOT NULL,
  summary_json MEDIUMTEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_crr_storm_ws_prop (workspace_id, property_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_crr_roof_passports (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  property_id BIGINT UNSIGNED NOT NULL,
  transfer_token VARCHAR(96) NOT NULL,
  entries_json MEDIUMTEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_crr_passport_token (transfer_token),
  KEY idx_va_crr_passport_ws (workspace_id, property_id)
) ENGINE=InnoDB;
