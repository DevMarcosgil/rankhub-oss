-- resumable
-- One contractor setup per business. Contact details, phone credentials,
-- Google tokens, jobs and checklist contents stay in their original stores.
CREATE TABLE IF NOT EXISTS contractor_setups (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  trade VARCHAR(40) NOT NULL,
  service_areas VARCHAR(500) NOT NULL,
  subaccount_hash CHAR(64) NULL,
  subaccount_checked_at DATETIME(3) NULL,
  profile_account_id BIGINT NULL,
  profile_checked_at DATETIME(3) NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id)
) ENGINE=InnoDB;
