-- 808: Setup wizard progress — one row per workspace+business (project).
-- Every step is independently done / skipped / pending so a new account can
-- start using RankHub crude on day one and finish setup later. Additive only.
CREATE TABLE IF NOT EXISTS onboarding_wizard (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  plan_tier VARCHAR(32) NOT NULL DEFAULT 'solo',
  current_step VARCHAR(32) NOT NULL DEFAULT 'business',
  steps_json JSON NULL,
  dismissed_at DATETIME(3) NULL,
  completed_at DATETIME(3) NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_onboarding_wizard_scope (workspace_id, project_id),
  KEY idx_onboarding_wizard_workspace (workspace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
