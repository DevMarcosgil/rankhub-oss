-- resumable
-- Runtime controls and conflict review added after the Realty sheet sync foundation in migration 241.
-- Keep each additive change separate so an interrupted upgrade can safely resume.
ALTER TABLE books_realty_sync_settings ADD COLUMN dry_run_version VARCHAR(40) NOT NULL DEFAULT '' AFTER dry_run_at;
ALTER TABLE books_realty_sync_settings ADD COLUMN dry_run_ok TINYINT(1) NOT NULL DEFAULT 0 AFTER dry_run_version;
ALTER TABLE books_realty_sync_settings ADD COLUMN mapping_updated_at DATETIME(3) NULL AFTER dry_run_summary;
ALTER TABLE books_realty_sync_settings ADD COLUMN app_sig VARCHAR(180) NOT NULL DEFAULT '' AFTER last_version;
ALTER TABLE books_realty_sync_settings ADD COLUMN enabled_by INT NULL AFTER last_result;
ALTER TABLE books_realty_sync_rows ADD COLUMN conflicts MEDIUMTEXT NULL AFTER base;
