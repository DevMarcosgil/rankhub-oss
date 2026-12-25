-- 647_integration_adapters_dark.sql
-- Unified Ship-Dark Integration Adapter Hub (flags OFF by default, zero credentials stored here).

CREATE TABLE IF NOT EXISTS integration_adapter_states (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  adapter_key VARCHAR(64) NOT NULL,
  mode ENUM('ship_dark', 'sandbox', 'live') NOT NULL DEFAULT 'ship_dark',
  enabled TINYINT(1) NOT NULL DEFAULT 0,
  preflight_passed TINYINT(1) NOT NULL DEFAULT 0,
  last_preflight_json TEXT NULL,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ias_scope_adapter (workspace_id, project_id, adapter_key)
) ENGINE=InnoDB;
