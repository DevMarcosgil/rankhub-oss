-- 644_pm_owner_statements_and_screening.sql
-- Track 3: PM Owner Statements, Trust Reconciliation & Ship-Dark Tenant Screening
-- extending Books ledger + Contacts graph (flags OFF by default, zero live bureau calls).

CREATE TABLE IF NOT EXISTS pm_owner_statements (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  property_id BIGINT UNSIGNED NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  opening_balance_cents BIGINT NOT NULL DEFAULT 0,
  rent_collected_cents BIGINT NOT NULL DEFAULT 0,
  expenses_cents BIGINT NOT NULL DEFAULT 0,
  management_fee_cents BIGINT NOT NULL DEFAULT 0,
  reserve_hold_cents BIGINT NOT NULL DEFAULT 0,
  owner_draw_cents BIGINT NOT NULL DEFAULT 0,
  closing_balance_cents BIGINT NOT NULL DEFAULT 0,
  trust_reconciled TINYINT(1) NOT NULL DEFAULT 1,
  statement_json LONGTEXT NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pmos_scope_prop_period (workspace_id, project_id, property_id, period_start, period_end),
  KEY idx_pmos_scope_prop (workspace_id, project_id, property_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_screening_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  contact_id BIGINT UNSIGNED NOT NULL,
  property_id BIGINT UNSIGNED NULL,
  unit_label VARCHAR(80) NOT NULL DEFAULT '',
  provider VARCHAR(60) NOT NULL DEFAULT 'ship_dark_stub',
  status ENUM('draft_pending_provider', 'consent_required', 'submitted', 'completed', 'canceled') NOT NULL DEFAULT 'draft_pending_provider',
  applicant_consent TINYINT(1) NOT NULL DEFAULT 0,
  consent_captured_at DATETIME NULL,
  notes VARCHAR(500) NOT NULL DEFAULT '',
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_pmsr_scope_contact (workspace_id, project_id, contact_id, status)
) ENGINE=InnoDB;
