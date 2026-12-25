CREATE TABLE IF NOT EXISTS va_learn_catalog_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  external_key VARCHAR(96) NOT NULL,
  source_kind VARCHAR(32) NOT NULL,
  title VARCHAR(200) NOT NULL,
  stage_tag VARCHAR(48) NOT NULL DEFAULT 'start',
  trade_tag VARCHAR(48) NOT NULL DEFAULT 'general',
  language_code VARCHAR(16) NOT NULL DEFAULT 'en',
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_learn_ws_ext (workspace_id, external_key)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_learner_progress (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  learner_id VARCHAR(120) NOT NULL,
  item_key VARCHAR(96) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'not_started',
  completed_at TIMESTAMP NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_progress_ws_learner_item (workspace_id, learner_id, item_key)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_start_track_exercises (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  learner_id VARCHAR(120) NOT NULL,
  exercise_key VARCHAR(64) NOT NULL,
  sandbox_project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  action_verified TINYINT(1) NOT NULL DEFAULT 0,
  verified_at TIMESTAMP NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_exercise_ws_learner (workspace_id, learner_id, exercise_key)
) ENGINE=InnoDB;
