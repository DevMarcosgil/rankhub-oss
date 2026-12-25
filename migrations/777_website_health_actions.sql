CREATE TABLE IF NOT EXISTS website_health_actions (
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  site_key CHAR(24) NOT NULL,
  check_key VARCHAR(60) NOT NULL,
  queue_id BIGINT UNSIGNED NOT NULL,
  revision INT UNSIGNED NOT NULL,
  due DATE NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  updated_by BIGINT UNSIGNED NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (workspace_id,project_id,site_key,check_key),
  UNIQUE KEY uq_health_queue (queue_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS website_health_action_events (
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  queue_id BIGINT UNSIGNED NOT NULL,
  revision INT UNSIGNED NOT NULL,
  actor_id BIGINT UNSIGNED NOT NULL,
  operation VARCHAR(20) NOT NULL,
  status VARCHAR(32) NOT NULL,
  happened_at DATETIME(3) NOT NULL,
  PRIMARY KEY (workspace_id,project_id,queue_id,revision)
) ENGINE=InnoDB;
