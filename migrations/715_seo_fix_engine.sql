-- RankHub / Vertical Agent — One-Button SEO, AI SEO (GEO) & GBP Fix Engine (external pack, adapted at intake 2026-12-09)
-- Intake adaptations vs the pack as delivered:
--   * The pack's `seo_fix_actions` COLLIDES with the shipped table of the same name (migration 581, src/seo/fixit.js,
--     different schema). The plan-layer actions table is therefore named `seo_fix_plan_actions`; the shipped
--     fixit table and engine are untouched.
--   * The approval token is stored HASHED (approval_token_hash, sha256 hex) — never plaintext.
-- Strict tenant isolation via project_id on every table. MariaDB dialect, additive, idempotent.

CREATE TABLE IF NOT EXISTS seo_fix_plans (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  project_id          BIGINT UNSIGNED NOT NULL,
  audit_run_id        BIGINT UNSIGNED NULL,
  domain              VARCHAR(255) NOT NULL,
  title               VARCHAR(255) NOT NULL,
  scope               ENUM('technical','onpage','geo_ai','gbp','full_push') NOT NULL DEFAULT 'full_push',
  status              ENUM('draft','dry_run_passed','approved','applying','applied','verified','rolled_back','failed') NOT NULL DEFAULT 'draft',
  triggered_by_type   ENUM('human','ai_agent') NOT NULL DEFAULT 'human',
  triggered_by_id     VARCHAR(128) NULL,
  target_cities_json  JSON NULL,
  summary_json        JSON NULL,
  approval_token_hash CHAR(64) NULL,
  approved_at         DATETIME NULL,
  applied_at          DATETIME NULL,
  verified_at         DATETIME NULL,
  created_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_sfp_project_status (project_id, status),
  KEY idx_sfp_project_domain (project_id, domain)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS seo_fix_plan_actions (
  id                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  project_id           BIGINT UNSIGNED NOT NULL,
  fix_plan_id          BIGINT UNSIGNED NOT NULL,
  pillar               ENUM('seo','geo_ai','gbp') NOT NULL,
  action_type          VARCHAR(64) NOT NULL,
  adapter              ENUM('wordpress_rest','wp_cli_ssh','gbp_api','static_git_pr','internal_draft') NOT NULL DEFAULT 'wordpress_rest',
  risk_tier            ENUM('safe_auto','review_required','infra_htaccess') NOT NULL DEFAULT 'safe_auto',
  target_url           VARCHAR(512) NOT NULL,
  status               ENUM('pending','dry_run_ok','applied','verified','rolled_back','failed','skipped') NOT NULL DEFAULT 'pending',
  before_snapshot_json JSON NULL,
  after_payload_json   JSON NOT NULL,
  verification_rule    JSON NULL,
  verification_result  JSON NULL,
  error_message        TEXT NULL,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_sfpa_plan (project_id, fix_plan_id, status),
  CONSTRAINT fk_sfpa_plan FOREIGN KEY (fix_plan_id) REFERENCES seo_fix_plans (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS seo_fix_executions (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  project_id        BIGINT UNSIGNED NOT NULL,
  fix_plan_id       BIGINT UNSIGNED NOT NULL,
  mode              ENUM('dry_run','apply','verify','rollback') NOT NULL,
  triggered_by_type ENUM('human','ai_agent') NOT NULL,
  triggered_by_id   VARCHAR(128) NULL,
  actions_total     INT UNSIGNED NOT NULL DEFAULT 0,
  actions_succeeded INT UNSIGNED NOT NULL DEFAULT 0,
  actions_failed    INT UNSIGNED NOT NULL DEFAULT 0,
  diff_summary_json JSON NULL,
  created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_sfe_plan (project_id, fix_plan_id, created_at),
  CONSTRAINT fk_sfe_plan FOREIGN KEY (fix_plan_id) REFERENCES seo_fix_plans (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
