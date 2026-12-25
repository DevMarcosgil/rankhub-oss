-- Keep the sanitized dry-run diagnostics after the form redirects back to the sync status page.
-- The summary includes tab titles, row counts, duplicate/missing keys and missing header names, never cell values.
ALTER TABLE books_realty_sync_settings ADD COLUMN dry_run_details MEDIUMTEXT NULL AFTER dry_run_summary;
