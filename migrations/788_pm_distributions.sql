-- resumable
-- Fee agreements are effective by month. A later version never edits an approved split.
CREATE TABLE IF NOT EXISTS pm_fee_contracts (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  effective_on DATE NOT NULL,
  rate_bp INT NOT NULL,
  minimum_cents BIGINT NOT NULL,
  placement_cents BIGINT NOT NULL,
  reference_text VARCHAR(200) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_pm_fee_contract (workspace_id, project_id, property_id, effective_on, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_owner_distributions (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  statement_id BIGINT NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  allocation_json LONGTEXT NOT NULL,
  reference_text VARCHAR(200) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_distribution_statement (workspace_id, project_id, property_id, statement_id),
  INDEX idx_pm_distribution_period (workspace_id, project_id, property_id, period_start, period_end)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_distribution_events (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  statement_id BIGINT NOT NULL,
  kind VARCHAR(20) NOT NULL,
  ownership_id BIGINT NOT NULL DEFAULT 0,
  amount_cents BIGINT NOT NULL,
  occurred_on DATE NOT NULL,
  journal_id BIGINT NOT NULL DEFAULT 0,
  reversal_of BIGINT NOT NULL DEFAULT 0,
  reference_text VARCHAR(200) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_pm_distribution_event (workspace_id, project_id, property_id, statement_id, id),
  INDEX idx_pm_distribution_journal (workspace_id, project_id, journal_id)
) ENGINE=InnoDB;
