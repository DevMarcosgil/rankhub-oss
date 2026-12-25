-- resumable
-- GHL parity lane 16, dialer. Additive. No ENGINE/CHARSET/COLLATE.
--   crm_call_scripts   a call script the dialer shows next to the contact (merge fields allowed)
--   crm_dial_queue     the power dialer's manual queue: contacts to call, in order; one open item per contact (checked in code)
CREATE TABLE IF NOT EXISTS crm_call_scripts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  body TEXT NOT NULL,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_call_script (workspace_id, project_id, name)
);

CREATE TABLE IF NOT EXISTS crm_dial_queue (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  script_id BIGINT NULL,
  assignee_id INT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'queued',
  position INT NOT NULL DEFAULT 0,
  attempts INT NOT NULL DEFAULT 0,
  last_attempt_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_dial_queue (workspace_id, project_id, status, position),
  INDEX idx_crm_dial_contact (workspace_id, project_id, contact_id)
);
