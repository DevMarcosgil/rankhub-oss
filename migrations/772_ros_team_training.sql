-- resumable
-- Owner-attested observations on existing Field workers. No documents, license
-- numbers, personal identity fields, hard-to-redact notes or external contact data.
CREATE TABLE IF NOT EXISTS ros_training_profiles (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  worker_id BIGINT NOT NULL,
  revision INT UNSIGNED NOT NULL,
  profile JSON NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,worker_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ros_training_events (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  worker_id BIGINT NOT NULL,
  revision INT UNSIGNED NOT NULL,
  actor_id INT NOT NULL,
  action_key VARCHAR(24) NOT NULL,
  details JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,worker_id,revision)
) ENGINE=InnoDB;
