-- 648_domain_cutover_readiness.sql
-- Domain cutover audit log (ops.example.com -> verticalagent.app; frozen domains protected).

CREATE TABLE IF NOT EXISTS platform_domain_cutover_audits (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  source_domain VARCHAR(160) NOT NULL,
  target_domain VARCHAR(160) NOT NULL,
  ready TINYINT(1) NOT NULL DEFAULT 0,
  audit_json LONGTEXT NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_pdca_scope_created (workspace_id, created_at)
) ENGINE=InnoDB;
