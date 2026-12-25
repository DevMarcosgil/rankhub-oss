-- resumable
-- An opt-in is for one live lease portal. A reissued link starts fresh.
CREATE TABLE IF NOT EXISTS pm_resident_channels (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  link_id BIGINT NOT NULL,
  opted_in TINYINT NOT NULL DEFAULT 0,
  revision BIGINT NOT NULL DEFAULT 1,
  changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY pm_channel (workspace_id, project_id, property_id, lease_id, link_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_resident_messages (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  link_id BIGINT NOT NULL,
  channel_revision BIGINT NOT NULL,
  request_key VARCHAR(64) NOT NULL,
  sender VARCHAR(12) NOT NULL,
  body TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  addressed_at DATETIME(3) NULL,
  addressed_by INT NULL,
  staff_note VARCHAR(500) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_resident_delivery (workspace_id, project_id, lease_id, link_id, sender, request_key),
  KEY pm_message_property (workspace_id, project_id, property_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_resident_surveys (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  link_id BIGINT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  target_id BIGINT NOT NULL,
  score TINYINT NOT NULL,
  body TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  addressed_at DATETIME(3) NULL,
  addressed_by INT NULL,
  staff_note VARCHAR(500) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_resident_response (workspace_id, project_id, lease_id, kind, target_id),
  KEY pm_survey_property (workspace_id, project_id, property_id, kind, created_at)
) ENGINE=InnoDB;
