-- resumable
-- Unit guest cards. Staff-only history has action labels and times, never names, notes or invite URLs.
CREATE TABLE IF NOT EXISTS pm_applications (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  unit_id BIGINT NOT NULL,
  created_by INT NOT NULL,
  created_on DATE NOT NULL,
  source_key VARCHAR(20) NOT NULL,
  stage VARCHAR(20) NOT NULL DEFAULT 'inquiry',
  next_step VARCHAR(20) NOT NULL DEFAULT 'contact',
  follow_up_on DATE NULL,
  first_tour_on DATE NULL,
  first_submitted_on DATE NULL,
  lease_id BIGINT NULL,
  redacted_at DATETIME(3) NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY pm_application_queue (workspace_id,project_id,property_id,follow_up_on),
  KEY pm_application_funnel (workspace_id,project_id,created_on,source_key)
) ENGINE=InnoDB;

-- A live, unexpired link is valid for one applicant and one submission only.
CREATE TABLE IF NOT EXISTS pm_applicants (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  application_id BIGINT NOT NULL,
  position_no INT NOT NULL,
  guest_name VARCHAR(160) NOT NULL,
  email VARCHAR(254) NOT NULL,
  token_hash CHAR(64) NULL,
  issued_by INT NULL,
  expires_at DATETIME(3) NULL,
  consented_at DATETIME(3) NULL,
  consent_version VARCHAR(20) NULL,
  answers_sealed MEDIUMTEXT NULL,
  UNIQUE KEY pm_applicant_order (workspace_id,project_id,application_id,position_no),
  KEY pm_applicant_link (token_hash)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_application_history (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  application_id BIGINT NOT NULL,
  user_id INT NULL,
  action_label VARCHAR(100) NOT NULL,
  happened_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY pm_application_trail (workspace_id,project_id,application_id,id)
) ENGINE=InnoDB;
