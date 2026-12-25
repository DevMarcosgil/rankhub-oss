-- Migration 728: CompanyCam Plus tables (photo checklists, checklist item photo bindings, and evidence stamps).
-- MariaDB 10.6+ contract: bare ENGINE=InnoDB;, zero DROP, INT on user/workspace keys, BIGINT on satellite keys.

CREATE TABLE IF NOT EXISTS field_photo_checklists (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  template_key VARCHAR(64) NOT NULL,
  title VARCHAR(160) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'open',
  created_by INT NULL,
  completed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_fpc_ws_job (workspace_id, project_id, job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_photo_checklist_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  checklist_id BIGINT NOT NULL,
  item_key VARCHAR(64) NOT NULL,
  photo_id BIGINT NOT NULL,
  linked_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fpcl_item_photo (checklist_id, item_key, photo_id),
  KEY idx_fpcl_ws_checklist (workspace_id, checklist_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_photo_stamps (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  photo_id BIGINT NOT NULL,
  stamp_sha256 CHAR(64) NOT NULL,
  stamped_at_iso VARCHAR(40) NOT NULL,
  gps_lat DECIMAL(10,7) NULL,
  gps_lng DECIMAL(10,7) NULL,
  audience VARCHAR(16) NOT NULL DEFAULT 'internal',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fps_photo_audience (photo_id, audience),
  KEY idx_fps_ws_photo (workspace_id, photo_id)
) ENGINE=InnoDB;
