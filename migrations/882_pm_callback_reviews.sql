-- resumable
-- A CRM handoff is a request. Staff disposition is independent of carrier status.
ALTER TABLE pm_leasing_calls ADD COLUMN IF NOT EXISTS party_key CHAR(64) NULL;
ALTER TABLE pm_leasing_calls ADD COLUMN IF NOT EXISTS bridge_session_id BIGINT NULL;
ALTER TABLE pm_leasing_calls ADD COLUMN IF NOT EXISTS bridge_line_id BIGINT NULL;
ALTER TABLE pm_leasing_calls ADD COLUMN IF NOT EXISTS bridge_result VARCHAR(20) NULL;
ALTER TABLE pm_leasing_calls ADD COLUMN IF NOT EXISTS reviewed_by INT NULL;
ALTER TABLE pm_leasing_calls ADD COLUMN IF NOT EXISTS reviewed_at DATETIME(3) NULL;

-- A keyed destination marker prevents another card from reusing a permission
-- after withdrawal. Do not keep the phone number, person or source card here.
CREATE TABLE IF NOT EXISTS pm_call_preferences (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  party_key CHAR(64) NOT NULL,
  withdrawn_at DATETIME(3) NULL,
  PRIMARY KEY (workspace_id,project_id,party_key)
) ENGINE=InnoDB;
