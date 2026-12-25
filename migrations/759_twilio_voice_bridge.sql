-- resumable
-- A fresh grant on every deployment also invalidates all outstanding callbacks.
CREATE TABLE IF NOT EXISTS crm_voice_bindings (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  number_id BIGINT NOT NULL,
  agent_id BIGINT NOT NULL,
  approved_by INT NOT NULL,
  approved_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  fingerprint CHAR(64) NOT NULL,
  grant_id CHAR(32) NOT NULL,
  PRIMARY KEY (workspace_id,project_id,number_id),
  UNIQUE KEY one_number (workspace_id,project_id,agent_id)
) ENGINE=InnoDB;
-- A single-use callback per call. No speech text, recording links or phone numbers.
CREATE TABLE IF NOT EXISTS crm_voice_turns (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  session_id BIGINT NOT NULL,
  grant_id CHAR(32) NOT NULL,
  agent_id BIGINT NOT NULL,
  step CHAR(32) NULL,
  phase VARCHAR(24) NOT NULL,
  turns INT NOT NULL DEFAULT 0,
  consent_at DATETIME(3) NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,session_id)
) ENGINE=InnoDB;
