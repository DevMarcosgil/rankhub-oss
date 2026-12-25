-- resumable
-- 114_field_sheet_sync.sql (track sheets, 2026-10-05): two-way sync between the Roofing Books Google Sheet and Jobs.
-- Spec: docs/superpowers/specs/2026-10-02-jobs-camera-design.md (rev 2, "Sync"); plan: docs/field/sheet-sync.md.
-- field_sync_settings: one row per project (sheet id, tab mapping, enabled flag, pull cursor, backoff). Off by default.
-- field_sync_links: row-level ids. Which app record a sheet row belongs to, the last values both sides agreed on (base,
-- the three-way merge's ancestor), who wrote last and when. Never holds a sheet row number as an identity (row_hint is
-- only a hint for line pairing; every write re-reads the sheet first).
-- field_sync_outbox: app -> sheet changes waiting for the drain. pending_key folds repeated edits of one record into one
-- row (NULL once done, so history rows never collide); version guards a record edited again while a drain was running.
CREATE TABLE IF NOT EXISTS field_sync_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  spreadsheet_id VARCHAR(128) NOT NULL DEFAULT '',
  mapping TEXT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 0,
  mapping_updated_at DATETIME(3) NULL,
  dry_run_at DATETIME(3) NULL,
  dry_run_summary VARCHAR(500) NOT NULL DEFAULT '',
  last_version VARCHAR(40) NOT NULL DEFAULT '',
  last_pull_at DATETIME(3) NULL,
  last_full_at DATETIME(3) NULL,
  last_push_at DATETIME(3) NULL,
  next_try_at DATETIME(3) NULL,
  backoff_s INT NOT NULL DEFAULT 0,
  last_error VARCHAR(500) NOT NULL DEFAULT '',
  last_result VARCHAR(500) NOT NULL DEFAULT '',
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_sync_settings_project (project_id),
  INDEX idx_field_sync_settings_scope (workspace_id, project_id),
  INDEX idx_field_sync_settings_enabled (enabled)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_sync_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  tab VARCHAR(16) NOT NULL,
  entity_id BIGINT NOT NULL,
  job_id BIGINT NULL,
  sheet_key VARCHAR(80) NOT NULL DEFAULT '',
  row_hint INT NULL,
  base TEXT NULL,
  state VARCHAR(12) NOT NULL DEFAULT 'ok',
  note VARCHAR(255) NOT NULL DEFAULT '',
  last_writer VARCHAR(8) NOT NULL DEFAULT '',
  last_synced_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_sync_links_entity (project_id, tab, entity_id),
  INDEX idx_field_sync_links_key (project_id, tab, sheet_key),
  INDEX idx_field_sync_links_scope (workspace_id, project_id, state)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_sync_outbox (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  entity VARCHAR(8) NOT NULL,
  entity_id BIGINT NOT NULL,
  op VARCHAR(8) NOT NULL DEFAULT 'upsert',
  payload TEXT NULL,
  pending_key VARCHAR(40) NULL,
  version INT NOT NULL DEFAULT 1,
  state VARCHAR(10) NOT NULL DEFAULT 'pending',
  attempts INT NOT NULL DEFAULT 0,
  last_error VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  done_at DATETIME(3) NULL,
  UNIQUE KEY uq_field_sync_outbox_pending (project_id, pending_key),
  INDEX idx_field_sync_outbox_state (workspace_id, project_id, state, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
