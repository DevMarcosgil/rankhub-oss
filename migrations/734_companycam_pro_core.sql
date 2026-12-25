-- Migration 725: CompanyCam Pro Core (Annotations, Before/After, Timelines, Walkthroughs, Pages, Capture Templates, Pin Comments, Geofence Events)
-- Extends shipped RankHub spines: field_jobs, field_photos, crm_contacts, field_checklist_templates, field_workspace_kv.
-- MariaDB 10.6+/12 compatible bare InnoDB DDL.

CREATE TABLE IF NOT EXISTS ccam_photo_annotations (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  photo_id BIGINT NOT NULL,
  job_id BIGINT NULL,
  version_num INT NOT NULL DEFAULT 1,
  layers_json LONGTEXT NOT NULL,
  svg_cache LONGTEXT NULL,
  created_by INT NULL,
  updated_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ccam_ann_photo_ver (workspace_id, project_id, photo_id, version_num),
  KEY idx_ccam_ann_photo (workspace_id, project_id, photo_id),
  KEY idx_ccam_ann_job (workspace_id, project_id, job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ccam_before_after_pairs (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  title VARCHAR(180) NOT NULL,
  before_photo_id BIGINT NOT NULL,
  after_photo_id BIGINT NOT NULL,
  layout_mode VARCHAR(32) NOT NULL DEFAULT 'split_slider',
  split_pct TINYINT NOT NULL DEFAULT 50,
  before_label VARCHAR(40) NOT NULL DEFAULT 'BEFORE',
  after_label VARCHAR(40) NOT NULL DEFAULT 'AFTER',
  brand_key VARCHAR(32) NOT NULL DEFAULT 'default',
  include_watermark TINYINT(1) NOT NULL DEFAULT 1,
  caption TEXT NULL,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ccam_ba_job (workspace_id, project_id, job_id),
  KEY idx_ccam_ba_photos (workspace_id, project_id, before_photo_id, after_photo_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ccam_project_timelines (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  title VARCHAR(180) NOT NULL,
  share_token_hash CHAR(64) NOT NULL,
  share_token_hint CHAR(6) NOT NULL,
  access_scope VARCHAR(32) NOT NULL DEFAULT 'view_only',
  pin_hash CHAR(64) NULL,
  tag_filter_json TEXT NULL,
  show_annotations TINYINT(1) NOT NULL DEFAULT 1,
  show_comments TINYINT(1) NOT NULL DEFAULT 0,
  show_timestamps TINYINT(1) NOT NULL DEFAULT 1,
  view_count INT NOT NULL DEFAULT 0,
  status VARCHAR(24) NOT NULL DEFAULT 'active',
  expires_at DATETIME NULL,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ccam_timeline_hash (share_token_hash),
  KEY idx_ccam_timeline_job (workspace_id, project_id, job_id, status),
  KEY idx_ccam_timeline_hint (share_token_hint)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ccam_walkthrough_notes (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  title VARCHAR(180) NOT NULL,
  summary TEXT NULL,
  transcript_text LONGTEXT NULL,
  segments_json LONGTEXT NULL,
  extracted_items_json LONGTEXT NULL,
  photo_ids_json TEXT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  recorded_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ccam_walkthrough_job (workspace_id, project_id, job_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ccam_field_pages (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  page_type VARCHAR(40) NOT NULL DEFAULT 'inspection',
  title VARCHAR(180) NOT NULL,
  blocks_json LONGTEXT NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  share_token_hash CHAR(64) NULL,
  share_token_hint CHAR(6) NULL,
  signed_by_name VARCHAR(120) NULL,
  signed_at DATETIME NULL,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ccam_pages_job (workspace_id, project_id, job_id, status),
  KEY idx_ccam_pages_hash (share_token_hash)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ccam_capture_templates (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  template_key VARCHAR(80) NOT NULL,
  name VARCHAR(160) NOT NULL,
  trade VARCHAR(64) NOT NULL DEFAULT 'general',
  description VARCHAR(255) NULL,
  shots_json LONGTEXT NOT NULL,
  enforce_completion TINYINT(1) NOT NULL DEFAULT 0,
  is_system TINYINT(1) NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ccam_tpl_key (workspace_id, project_id, template_key),
  KEY idx_ccam_tpl_scope (workspace_id, project_id, trade)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ccam_photo_comments (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  photo_id BIGINT NOT NULL,
  job_id BIGINT NULL,
  parent_comment_id BIGINT NULL,
  author_user_id INT NULL,
  author_name VARCHAR(120) NOT NULL,
  body TEXT NOT NULL,
  pin_x DECIMAL(6,4) NULL,
  pin_y DECIMAL(6,4) NULL,
  mentions_json TEXT NULL,
  resolved TINYINT(1) NOT NULL DEFAULT 0,
  resolved_by INT NULL,
  resolved_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ccam_comments_photo (workspace_id, project_id, photo_id, created_at),
  KEY idx_ccam_comments_job (workspace_id, project_id, job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ccam_geofence_events (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NULL,
  job_id BIGINT NULL,
  event_type VARCHAR(24) NOT NULL DEFAULT 'match',
  latitude DECIMAL(10,7) NOT NULL,
  longitude DECIMAL(10,7) NOT NULL,
  accuracy_m DECIMAL(8,2) NULL,
  distance_m DECIMAL(10,2) NULL,
  confidence VARCHAR(24) NOT NULL DEFAULT 'high',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ccam_geo_scope (workspace_id, project_id, created_at),
  KEY idx_ccam_geo_job (workspace_id, project_id, job_id)
) ENGINE=InnoDB;
