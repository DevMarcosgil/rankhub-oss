-- resumable
-- Frozen calculation and lease roster for every review. Discarding frees its source reference.
CREATE TABLE IF NOT EXISTS pm_recovery_batches (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  source_ref VARCHAR(100) NOT NULL,
  reference_slot BIGINT NOT NULL DEFAULT 0,
  category VARCHAR(80) NOT NULL,
  method VARCHAR(24) NOT NULL,
  start_on DATE NOT NULL,
  end_on DATE NOT NULL,
  due_on DATE NOT NULL,
  snapshot_json LONGTEXT NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'review',
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  decided_by INT NULL,
  decided_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_recovery_source (workspace_id, project_id, property_id, source_ref, reference_slot),
  KEY pm_recovery_period (workspace_id, project_id, property_id, state, start_on, end_on)
) ENGINE=InnoDB;
-- Only approved batches have lines. A credit or zero balance never generates a charge.
CREATE TABLE IF NOT EXISTS pm_recovery_lines (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  batch_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  balance_cents BIGINT NOT NULL,
  charge_id BIGINT NOT NULL DEFAULT 0,
  credit_reference VARCHAR(120) NULL,
  resolved_at DATETIME(3) NULL,
  resolved_by INT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_recovery_lease (workspace_id, project_id, batch_id, lease_id),
  KEY pm_recovery_charge (workspace_id, project_id, charge_id)
) ENGINE=InnoDB;
