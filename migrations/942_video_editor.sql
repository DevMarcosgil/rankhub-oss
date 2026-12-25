-- Video Editor (Dec 25, 2026): the in-app video editor's records — projects,
-- their media bins, one timeline per project, and the render queue rows.
-- Every table is scoped by workspace_id + project_id like every other table.
-- Media rows point at bytes that already live in the fleet's file pipeline
-- (an upload's storage key, or a field_photos row for job media); renders
-- write their MP4 back through the same pipeline and keep the key here.
-- Additive + idempotent.
CREATE TABLE IF NOT EXISTS video_projects (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  title VARCHAR(255) NOT NULL,
  status VARCHAR(40) NOT NULL DEFAULT 'draft',
  aspect VARCHAR(10) NOT NULL DEFAULT '16:9',
  job_id BIGINT UNSIGNED NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY video_project_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS video_media (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  video_project_id BIGINT UNSIGNED NOT NULL,
  source_type VARCHAR(20) NOT NULL DEFAULT 'upload',
  ref VARCHAR(512) NOT NULL,
  name VARCHAR(255) NOT NULL DEFAULT '',
  duration_ms INT NULL,
  meta TEXT NOT NULL,
  sort INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY video_media_scope (workspace_id, project_id, video_project_id, sort, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS video_timelines (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  video_project_id BIGINT UNSIGNED NOT NULL,
  tracks TEXT NOT NULL,
  version INT NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY video_timeline_project (workspace_id, project_id, video_project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS video_renders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  video_project_id BIGINT UNSIGNED NOT NULL,
  format VARCHAR(20) NOT NULL DEFAULT 'mp4',
  aspect VARCHAR(10) NOT NULL DEFAULT '16:9',
  status VARCHAR(20) NOT NULL DEFAULT 'queued',
  output_key VARCHAR(512) NULL,
  error TEXT NULL,
  job_id BIGINT UNSIGNED NULL,
  duration_ms INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at DATETIME(3) NULL,
  KEY video_render_scope (workspace_id, project_id, video_project_id, id),
  KEY video_render_status (status, id)
) ENGINE=InnoDB;
