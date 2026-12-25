-- resumable
-- Staff-only rent planning. The opening and closing snapshots do not post financial entries.
-- Slot 1 identifies the only open schedule per lease. Closed plans use their id plus one.
CREATE TABLE IF NOT EXISTS pm_installment_plans (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  active_slot BIGINT UNSIGNED NOT NULL DEFAULT 1,
  opened_on DATE NOT NULL,
  opened_by INT NOT NULL,
  opened_at DATETIME(3) NOT NULL,
  opening_json LONGTEXT NOT NULL,
  closed_on DATE NULL,
  closed_by INT NULL,
  closed_at DATETIME(3) NULL,
  closed_reason VARCHAR(24) NULL,
  closing_json LONGTEXT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_plan_one_open (workspace_id, project_id, lease_id, active_slot),
  KEY pm_plan_by_property (workspace_id, project_id, property_id, lease_id)
) ENGINE=InnoDB;
