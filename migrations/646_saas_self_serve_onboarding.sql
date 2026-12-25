-- 646_saas_self_serve_onboarding.sql
-- Self-serve SaaS onboarding, plan entitlements, and Clay starter pack provisioning (Ship Dark).

CREATE TABLE IF NOT EXISTS saas_onboarding_sessions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  plan_tier ENUM('solo', 'growth', 'enterprise') NOT NULL DEFAULT 'solo',
  industry_pack ENUM('solo_roofer', 'property_services', 'property_manager', 'realty_team', 'facility_committee', 'multi_branch_enterprise') NOT NULL DEFAULT 'solo_roofer',
  company_name VARCHAR(160) NOT NULL,
  primary_domain VARCHAR(160) NOT NULL DEFAULT '',
  ship_dark_mode TINYINT(1) NOT NULL DEFAULT 1,
  checklist_json LONGTEXT NOT NULL,
  completed_at DATETIME NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_sos_scope (workspace_id, project_id),
  KEY idx_sos_plan (plan_tier, industry_pack)
) ENGINE=InnoDB;
