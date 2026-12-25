-- 831_books_qbo_wave2.sql — QuickBooks parity wave 2 (2026-12-15): billable charges (unbilled
-- charges that land on a customer invoice), saved reports, owner draws/contributions.
-- Vendor credits ride the existing field_company_expenses kind='credit'; payroll liabilities and
-- the close checklist read the ledger directly. Additive only.
-- resumable

CREATE TABLE IF NOT EXISTS books_billable_charges (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  contact_id BIGINT UNSIGNED NULL,
  party VARCHAR(160) NOT NULL DEFAULT '',
  job_id BIGINT UNSIGNED NULL,
  description VARCHAR(255) NOT NULL DEFAULT '',
  amount_cents BIGINT NOT NULL DEFAULT 0,
  charge_date DATE NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'unbilled',
  document_id BIGINT UNSIGNED NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_books_charges_scope (workspace_id, project_id, status, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS books_saved_reports (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(160) NOT NULL DEFAULT '',
  report_slug VARCHAR(64) NOT NULL DEFAULT '',
  params_json TEXT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_books_saved_reports_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS books_owner_draws (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'draw',
  amount_cents BIGINT NOT NULL DEFAULT 0,
  draw_date DATE NOT NULL,
  memo VARCHAR(255) NOT NULL DEFAULT '',
  journal_id BIGINT UNSIGNED NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_books_draws_scope (workspace_id, project_id, draw_date, id)
) ENGINE=InnoDB;
