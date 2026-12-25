-- 645_clay_facility_pack_templates.sql
-- Track 4: Brand-neutral Reusable Facility / Church / HOA Maintenance Starter Pack
-- generalized from the Beattyville pilot for the Clay Library.

CREATE TABLE IF NOT EXISTS clay_facility_pack_instances (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  preset ENUM('church_assembly', 'hoa_common_area', 'commercial_building') NOT NULL DEFAULT 'commercial_building',
  facility_name VARCHAR(160) NOT NULL,
  address_line VARCHAR(240) NOT NULL DEFAULT '',
  approval_threshold_cents BIGINT UNSIGNED NULL,
  strict_card_only_needs_bid TINYINT(1) NOT NULL DEFAULT 1,
  require_safety_checklist TINYINT(1) NOT NULL DEFAULT 1,
  pack_json LONGTEXT NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_cfpi_scope_preset (workspace_id, project_id, preset)
) ENGINE=InnoDB;
