-- resumable
-- Signed USD cents allocated to a beneficiary from an existing Books bank journal line.
-- A line id of 0 is the bank opening balance. Corrections append an equal opposite entry.
CREATE TABLE IF NOT EXISTS pm_trust_allocations (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_account_id BIGINT NOT NULL,
  property_id BIGINT NOT NULL,
  beneficiary VARCHAR(40) NOT NULL,
  beneficiary_name VARCHAR(480) NOT NULL,
  line_id BIGINT NOT NULL,
  effective_on DATE NOT NULL,
  amount_cents BIGINT NOT NULL,
  reversal_of BIGINT NOT NULL DEFAULT 0,
  due_on DATE NULL,
  reason VARCHAR(220) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_pm_trust_bank (workspace_id, project_id, bank_account_id, id),
  INDEX idx_pm_trust_property (workspace_id, project_id, property_id, beneficiary)
) ENGINE=InnoDB;
-- Immutable snapshots. A reopening carries the id of the sign-off it supersedes.
CREATE TABLE IF NOT EXISTS pm_trust_reviews (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_account_id BIGINT NOT NULL,
  statement_id BIGINT NOT NULL,
  through_on DATE NOT NULL,
  reopening_of BIGINT NOT NULL DEFAULT 0,
  reason VARCHAR(220) NOT NULL,
  snapshot_json LONGTEXT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_pm_trust_reviews_bank (workspace_id, project_id, bank_account_id, id)
) ENGINE=InnoDB;
