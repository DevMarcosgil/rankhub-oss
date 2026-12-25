-- One current control per target. Workspace-wide controls use project 0.
-- Run controls always use the parent project. A resume keeps the emergency
-- cutoff so a sleeping worker cannot later restart pre-stop instructions.
CREATE TABLE IF NOT EXISTS harness_controls (
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  kind ENUM('all','role','key','tool','run') NOT NULL,
  target VARCHAR(160) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  mode ENUM('pause','stop','resume') NOT NULL,
  stopped_at DATETIME(3) NULL,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
  changed_by BIGINT UNSIGNED NOT NULL,
  changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, kind, target)
) ENGINE=InnoDB;
