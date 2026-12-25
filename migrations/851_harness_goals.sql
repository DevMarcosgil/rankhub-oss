-- The connector is scoped to one owner and project. Never store the provider key in jobs, logs or plans.
CREATE TABLE IF NOT EXISTS harness_goal_connections (
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  api_key_id BIGINT UNSIGNED NOT NULL,
  provider VARCHAR(32) NOT NULL,
  model VARCHAR(100) NOT NULL,
  credential TEXT NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY(workspace_id,project_id),
  UNIQUE KEY uq_goal_actor(workspace_id,api_key_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS harness_goals (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  api_key_id BIGINT UNSIGNED NOT NULL,
  contact_id BIGINT UNSIGNED NOT NULL,
  request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  revision INT UNSIGNED NOT NULL,
  goal TEXT NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'queued',
  reason VARCHAR(60) NULL,
  clarification VARCHAR(500) NULL,
  plan_json MEDIUMTEXT NULL,
  reservation_id CHAR(36) NULL,
  run_id BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_goal_request(workspace_id,project_id,request_id),
  KEY ix_goals(workspace_id,project_id,status,id)
) ENGINE=InnoDB;
