-- resumable
-- One owner-approved Bridge grant per business. The grant and source account
-- identifiers are inside an authenticated, tenant-bound encrypted envelope.
CREATE TABLE IF NOT EXISTS pm_simplefin_connections (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  owner_id INT NOT NULL,
  public_id CHAR(32) NOT NULL,
  sealed MEDIUMTEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  disconnected_at DATETIME(3) NULL,
  operation_id CHAR(32) NOT NULL DEFAULT '',
  busy_until DATETIME(3) NULL,
  UNIQUE KEY pm_simplefin_business (workspace_id, project_id)
) ENGINE=InnoDB;

-- A source account may be mapped once per grant. Replacing a grant does not
-- erase the provenance of prior imports. No remote names or raw IDs here.
CREATE TABLE IF NOT EXISTS pm_simplefin_mappings (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_account_id BIGINT NOT NULL,
  public_id CHAR(32) NOT NULL,
  source_key CHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_attempt_at DATETIME(3) NULL,
  last_success_at DATETIME(3) NULL,
  warning VARCHAR(32) NOT NULL DEFAULT '',
  start_on DATE NULL,
  end_on DATE NULL,
  added INT NOT NULL DEFAULT 0,
  duplicates INT NOT NULL DEFAULT 0,
  skipped INT NOT NULL DEFAULT 0,
  UNIQUE KEY pm_simplefin_mapping (workspace_id, project_id, public_id, bank_account_id),
  UNIQUE KEY pm_simplefin_source (workspace_id, project_id, public_id, source_key)
) ENGINE=InnoDB;
