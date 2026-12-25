-- resumable
-- Schedules only generate reviewable charge drafts. Existing charge and
-- invoice records keep their original amounts after any schedule changes.
CREATE TABLE IF NOT EXISTS pm_fee_plans (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  fee_label VARCHAR(96) NOT NULL,
  amount_cents BIGINT NOT NULL,
  interval_unit VARCHAR(8) NOT NULL,
  interval_count INT NOT NULL,
  first_on DATE NOT NULL,
  occurrences INT NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX pm_fee_plans_by_property (workspace_id,project_id,property_id,id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_fee_dates (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  plan_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  tenant_id BIGINT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  fee_label VARCHAR(96) NOT NULL,
  due_on DATE NOT NULL,
  active_slot BIGINT UNSIGNED NOT NULL DEFAULT 1,
  state VARCHAR(16) NOT NULL DEFAULT 'scheduled',
  charge_id BIGINT NOT NULL DEFAULT 0,
  changed_at DATETIME(3) NULL,
  UNIQUE KEY pm_fee_dates_unique (workspace_id,project_id,lease_id,kind,fee_label,due_on,active_slot),
  INDEX pm_fee_dates_next (workspace_id,project_id,state,due_on),
  INDEX pm_fee_dates_plan (workspace_id,project_id,plan_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_fee_changes (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  plan_id BIGINT NOT NULL,
  action VARCHAR(16) NOT NULL,
  old_cents BIGINT NOT NULL,
  next_cents BIGINT NOT NULL,
  reason VARCHAR(300) NOT NULL,
  changed_by INT NOT NULL,
  changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX pm_fee_history (workspace_id,project_id,property_id,plan_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_fee_policies (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  max_cents BIGINT NOT NULL,
  annual_limit INT NOT NULL,
  terms VARCHAR(500) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX pm_fee_policy_current (workspace_id,project_id,property_id,id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_fee_waivers (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  policy_id BIGINT NOT NULL,
  charge_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  charge_revision INT NOT NULL,
  amount_cents BIGINT NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'pending',
  active_slot BIGINT UNSIGNED NOT NULL DEFAULT 1,
  reason VARCHAR(300) NOT NULL,
  requested_by INT NOT NULL,
  requested_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  decision_note VARCHAR(300) NULL,
  decided_by INT NULL,
  decided_at DATETIME(3) NULL,
  decided_on DATE NULL,
  UNIQUE KEY pm_fee_pending (workspace_id,project_id,charge_id,active_slot),
  INDEX pm_fee_approved (workspace_id,project_id,property_id,lease_id,state,decided_on)
) ENGINE=InnoDB;
