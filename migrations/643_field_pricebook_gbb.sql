-- 643_field_pricebook_gbb.sql
-- Track 2: ServiceTitan-grade Visual Pricebook & Good/Better/Best packages
-- extending field_catalog / estimate_assemblies (unit costs/prices nullable, never invented).

CREATE TABLE IF NOT EXISTS field_pricebook_packages (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  group_key VARCHAR(80) NOT NULL,
  tier ENUM('good', 'better', 'best') NOT NULL DEFAULT 'good',
  title VARCHAR(160) NOT NULL,
  subtitle VARCHAR(240) NOT NULL DEFAULT '',
  bullets_json TEXT NOT NULL,
  items_json LONGTEXT NOT NULL,
  target_margin_pct DECIMAL(5,2) NOT NULL DEFAULT 35.00,
  is_recommended TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  updated_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fpp_scope_group_tier (workspace_id, project_id, group_key, tier),
  KEY idx_fpp_scope_active (workspace_id, project_id, is_active)
) ENGINE=InnoDB;
