-- resumable
-- The plan is private to one business. No workspace or project is provisioned on a read.
CREATE TABLE IF NOT EXISTS business_journeys (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 0,
  stage VARCHAR(16) NOT NULL DEFAULT 'solo',
  milestones JSON NOT NULL,
  hiring JSON NULL,
  deal JSON NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS business_journey_events (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  revision INT UNSIGNED NOT NULL,
  actor_id INT NOT NULL,
  action_key VARCHAR(24) NOT NULL,
  detail VARCHAR(190) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, revision)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS business_procedure_versions (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  procedure_id INT UNSIGNED NOT NULL,
  version INT UNSIGNED NOT NULL,
  title VARCHAR(100) NOT NULL,
  responsible VARCHAR(100) NOT NULL,
  steps TEXT NOT NULL,
  actor_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, procedure_id, version)
) ENGINE=InnoDB;
