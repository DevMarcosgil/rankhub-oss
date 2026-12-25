-- resumable
-- 139_r13_photos.sql (round 13, track 6: CompanyCam photos + AI, 2026-10-06). MySQL 8 and MariaDB 10.11.
-- CREATE TABLE IF NOT EXISTS and one ADD COLUMN / ADD INDEX per statement, so a replay after a crash is safe (the runner
-- skips a column or index that already exists). Every new table is scoped by workspace_id + project_id.
--   social_posts.source / source_ref   where a draft came from ('field_photos' + the photo ids), so the Poster shows a
--                                      "From job photos" badge. Drafts made from photos are never scheduled here.
--   field_stars                        a login's starred jobs and photos (the Starred view on /field/feed).
--   field_user_prefs                   small per-login choices, e.g. the Feed view (grid / list / timeline).
--   field_recap_ai                     the optional AI paragraph for one project's daily photo recap, one per day
--                                      (cached: a second Run for the same day costs nothing). Cost kept for the cap.
--   field_ai_proposals                 AI-proposed checklist items / to-dos shown as read-back cards. Nothing is written
--                                      to checklists or tasks until a person confirms; confirmed rows say what was made.
-- field_photos.transcript* (131) is reused for video transcripts; field_ai_translations (116) caches comment translations
-- (source_kind 'comment' for a photo comment, 'note' for a job thread note).
ALTER TABLE social_posts ADD COLUMN source VARCHAR(24) NULL;
ALTER TABLE social_posts ADD COLUMN source_ref VARCHAR(255) NULL;

CREATE TABLE IF NOT EXISTS field_stars (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  ref_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_stars (workspace_id, project_id, user_id, kind, ref_id),
  INDEX idx_field_stars_user (workspace_id, user_id, project_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS field_user_prefs (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  pref_key VARCHAR(40) NOT NULL,
  value VARCHAR(255) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, user_id, pref_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS field_recap_ai (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  day DATE NOT NULL,
  body TEXT NOT NULL,
  trigger_kind VARCHAR(12) NOT NULL DEFAULT 'run',
  ai_model VARCHAR(80) NULL,
  ai_input_tokens INT NULL,
  ai_output_tokens INT NULL,
  cost_usd DECIMAL(10,4) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_recap_ai_day (workspace_id, project_id, day),
  INDEX idx_field_recap_ai_month (workspace_id, project_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS field_ai_proposals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  items MEDIUMTEXT NOT NULL,
  photo_ids TEXT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'proposed',
  result MEDIUMTEXT NULL,
  ai_model VARCHAR(80) NULL,
  ai_input_tokens INT NULL,
  ai_output_tokens INT NULL,
  created_by INT NULL,
  confirmed_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  confirmed_at DATETIME(3) NULL,
  INDEX idx_field_ai_proposals_job (workspace_id, project_id, job_id, status, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
