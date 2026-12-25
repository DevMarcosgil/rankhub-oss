-- GHL parity wave 2, lane 10 (2026-10-19): native memberships, part 4 - portal settings and import records.
--   mem_settings       one row per project: the portal name, accent colour and logo link (the white-label install manifest reads them), how long
--                      a login link lives (days), and whether the member portal is on at all (off = every member link answers 404).
--   mem_import_log     one row per course import (JSON file) so a repeat can be spotted: source label, the course it made and its lesson count.
-- resumable
CREATE TABLE IF NOT EXISTS mem_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 1,
  portal_name VARCHAR(80) NOT NULL DEFAULT '',
  accent VARCHAR(7) NOT NULL DEFAULT '#1f3a5f',
  logo_url VARCHAR(500) NULL,
  welcome_text VARCHAR(400) NULL,
  link_days INT NOT NULL DEFAULT 30,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_settings (project_id)
);
CREATE TABLE IF NOT EXISTS mem_import_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  course_id BIGINT NOT NULL,
  source VARCHAR(40) NOT NULL DEFAULT 'json',
  lessons INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_import_log (workspace_id, project_id)
);
