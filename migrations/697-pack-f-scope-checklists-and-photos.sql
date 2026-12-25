CREATE TABLE IF NOT EXISTS va_interior_scope_checklists (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  job_id BIGINT UNSIGNED NOT NULL,
  lines_json MEDIUMTEXT NOT NULL,
  photo_count INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_scope_cl_ws_job (workspace_id, job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_proposal_photo_routine (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  job_id BIGINT UNSIGNED NOT NULL,
  shot_type VARCHAR(32) NOT NULL,
  target_section VARCHAR(32) NOT NULL DEFAULT 'proposal_photos',
  pair_group VARCHAR(64) NULL,
  phase VARCHAR(16) NOT NULL DEFAULT 'before',
  photo_ref VARCHAR(255) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_prop_photo_ws_job (workspace_id, job_id)
) ENGINE=InnoDB;
