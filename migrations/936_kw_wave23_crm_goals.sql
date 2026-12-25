-- KW Wave 2 F6 (Dec 24, 2026): CRM goal targets (actual vs target).
-- One row per goal: a metric, a target and the period it covers. Actuals are
-- computed from the tables that already hold the work (crm_opportunities,
-- crm_contacts, crm_activity) at read time — there is no counters table to
-- drift. Additive + idempotent.
CREATE TABLE IF NOT EXISTS crm_goals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  period_type VARCHAR(8) NOT NULL DEFAULT 'month',
  metric VARCHAR(24) NOT NULL,
  target BIGINT NOT NULL,
  starts_on DATE NOT NULL,
  ends_on DATE NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_goals (workspace_id, project_id, starts_on, ends_on)
) ENGINE=InnoDB;
