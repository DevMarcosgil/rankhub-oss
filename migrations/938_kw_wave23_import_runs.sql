-- KW Wave 2 F8 (Dec 24, 2026): the import history log.
-- crm_import_batches (W1.4) already records CSV and record imports for the
-- contacts page; what was missing is one normalized run log every importer
-- writes on completion — including the GoHighLevel import, which recorded
-- nothing — with the counts a history view needs (rows in / created /
-- updated / skipped / failed) instead of a JSON blob to dig through.
-- Importers keep writing their batch rows exactly as before; this table is
-- additive bookkeeping written at each importer's finish. Additive +
-- idempotent.
CREATE TABLE IF NOT EXISTS crm_import_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source VARCHAR(16) NOT NULL,
  file_name VARCHAR(255) NOT NULL DEFAULT '',
  rows_in INT NOT NULL DEFAULT 0,
  created_count INT NOT NULL DEFAULT 0,
  updated_count INT NOT NULL DEFAULT 0,
  skipped_count INT NOT NULL DEFAULT 0,
  failed_count INT NOT NULL DEFAULT 0,
  error_csv_path VARCHAR(500) NULL,
  batch_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_import_runs (workspace_id, project_id, id)
) ENGINE=InnoDB;
