-- resumable
-- JobNimbus batch 3 (2026-10-04): the Jobs lane report builder and what hangs off it. One saved report is a
-- record type plus a definition (columns, filters, sort, group_by, aggregates) kept as JSON text and validated
-- against the field whitelist in src/field/report-builder.js on every read; nothing in the definition is ever an
-- SQL identifier. Presets are seeded per project on first visit (preset keeps them from doubling). Schedules
-- email a saved report as CSV or Excel; alerts compare one aggregate with a threshold on the same worker job.
-- Dashboard widgets are per user. Budgets are planned cents per job and cost type next to the Job Costing
-- actuals. Commissions are bookkeeping rows computed from a plan; nothing here pays anyone. Money is cents.
CREATE TABLE IF NOT EXISTS field_reports (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  owner_id INT NULL,
  name VARCHAR(120) NOT NULL,
  record_type VARCHAR(24) NOT NULL,
  definition TEXT NOT NULL,
  shared TINYINT(1) NOT NULL DEFAULT 1,
  folder VARCHAR(80) NOT NULL DEFAULT '',
  preset VARCHAR(40) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_report_preset (project_id, preset),
  INDEX idx_field_reports_scope (workspace_id, project_id, folder, name)
);
CREATE TABLE IF NOT EXISTS field_report_schedules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  report_id BIGINT NOT NULL,
  cadence VARCHAR(8) NOT NULL,
  recipients VARCHAR(1000) NOT NULL,
  format VARCHAR(4) NOT NULL DEFAULT 'csv',
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  last_run_at DATETIME NULL,
  last_result VARCHAR(500) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_report_schedules_report (report_id),
  INDEX idx_field_report_schedules_due (enabled, last_run_at)
);
CREATE TABLE IF NOT EXISTS field_report_alerts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  report_id BIGINT NOT NULL,
  metric VARCHAR(40) NOT NULL,
  aggregate VARCHAR(5) NOT NULL DEFAULT 'count',
  comparator VARCHAR(3) NOT NULL,
  threshold BIGINT NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  last_seen_value BIGINT NULL,
  last_checked_at DATETIME NULL,
  last_fired_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_report_alerts_report (report_id)
);
CREATE TABLE IF NOT EXISTS field_dashboard_widgets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  report_id BIGINT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  metric VARCHAR(40) NOT NULL DEFAULT '',
  position INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_dashboard_widgets_user (workspace_id, project_id, user_id, position)
);
CREATE TABLE IF NOT EXISTS field_budgets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  cost_type VARCHAR(16) NOT NULL,
  planned_cents BIGINT NOT NULL,
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_budget (job_id, cost_type),
  INDEX idx_field_budgets_scope (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS field_commission_plans (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  basis VARCHAR(16) NOT NULL,
  rate_bp INT NOT NULL DEFAULT 0,
  flat_cents BIGINT NOT NULL DEFAULT 0,
  applies_to_role VARCHAR(40) NOT NULL DEFAULT '',
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_commission_plans_scope (workspace_id, project_id, active)
);
CREATE TABLE IF NOT EXISTS field_commissions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  worker_id BIGINT NULL,
  sales_rep VARCHAR(80) NOT NULL DEFAULT '',
  plan_id BIGINT NOT NULL,
  basis_cents BIGINT NOT NULL,
  computed_cents BIGINT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  paid_at DATETIME NULL,
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_commissions_job (job_id),
  INDEX idx_field_commissions_scope (workspace_id, project_id, status)
);
