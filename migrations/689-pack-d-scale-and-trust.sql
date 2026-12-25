CREATE TABLE IF NOT EXISTS va_rebill_draft_invoices (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  period_key VARCHAR(16) NOT NULL,
  usage_cents INT NOT NULL DEFAULT 0,
  markup_cents INT NOT NULL DEFAULT 0,
  total_cents INT NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'draft_pending_approval',
  owner_approved TINYINT(1) NOT NULL DEFAULT 0,
  charge_executed TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_rebill_ws_period (workspace_id, period_key)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_agency_child_workspaces (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  parent_workspace_id BIGINT UNSIGNED NOT NULL,
  child_workspace_slug VARCHAR(96) NOT NULL,
  brand_name VARCHAR(160) NOT NULL,
  plan_code VARCHAR(32) NOT NULL DEFAULT 'pro',
  status VARCHAR(32) NOT NULL DEFAULT 'provisioned_dark',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_agency_child (parent_workspace_id, child_workspace_slug)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_trust_pages_config (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  dpa_text MEDIUMTEXT NOT NULL,
  backup_policy_text MEDIUMTEXT NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_trust_ws (workspace_id)
) ENGINE=InnoDB;
