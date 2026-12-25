-- resumable
-- Immutable versions of the operator's internal defaults. These are not statutory limits.
CREATE TABLE IF NOT EXISTS pm_renewal_policies (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  term_months INT NOT NULL,
  default_bp INT NOT NULL,
  cap_bp INT NOT NULL,
  notice_days INT NOT NULL,
  spacing_days INT NOT NULL,
  reason VARCHAR(300) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX pm_renewal_policy_versions (workspace_id,project_id,id)
) ENGINE=InnoDB;

-- A renewal points to its ordinary editable draft lease. An increase stays a
-- proposal until a staff member confirms the notice and the reviewed terms.
CREATE TABLE IF NOT EXISTS pm_renewal_actions (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  lease_revision INT NOT NULL,
  policy_id BIGINT NOT NULL,
  action_type VARCHAR(12) NOT NULL,
  state VARCHAR(16) NOT NULL,
  start_on DATE NOT NULL,
  end_on DATE NULL,
  previous_cents BIGINT NOT NULL,
  proposed_cents BIGINT NOT NULL,
  result_id BIGINT NOT NULL DEFAULT 0,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  noticed_on DATE NULL,
  evidence_ref VARCHAR(300) NULL,
  reviewed_by INT NULL,
  reviewed_at DATETIME(3) NULL,
  INDEX pm_renewal_by_lease (workspace_id,project_id,lease_id,state),
  INDEX pm_renewal_by_property (workspace_id,project_id,property_id,id)
) ENGINE=InnoDB;
