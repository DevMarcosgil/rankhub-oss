-- 642_books_diligence_room.sql
-- Track 1: Exit / PE Diligence Room inside Books (extends Books ledger, zero new silos).

CREATE TABLE IF NOT EXISTS books_diligence_snapshots (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  label VARCHAR(160) NOT NULL DEFAULT 'Exit Diligence Snapshot',
  readiness_score TINYINT UNSIGNED NOT NULL DEFAULT 0,
  snapshot_json LONGTEXT NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_bds_scope_created (workspace_id, project_id, created_at)
) ENGINE=InnoDB;
