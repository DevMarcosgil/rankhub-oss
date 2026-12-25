-- resumable
-- 123_r11_photos.sql (r11 photos track, 2026-10-05). Three small additions, each replay-safe (an existing index or
-- column is skipped by the runner, the table is CREATE TABLE IF NOT EXISTS). MariaDB 10.11 and MySQL 8.
--   BUG-044  field_photos.sha256 already exists (090). This index makes the per-job "same bytes" lookup on upload
--            cheap: a new client_uuid carrying bytes already filed on the same job returns the existing photo.
--            Rows without a hash are hashed lazily by the upload path (src/field/photo-ingest.js); no bulk backfill.
--   BQ-13    field_job_geofences: the per-job auto-filing radius for the Camera (default 150 m when a job has no row).
--   BUG-055  field_webhook_deliveries.request_headers: the headers a delivery sent (JSON), shown in the delivery log.
--            The signature header is an HMAC of the body, never the secret itself.
ALTER TABLE field_photos ADD INDEX idx_field_photos_job_sha (project_id, job_id, sha256);

CREATE TABLE IF NOT EXISTS field_job_geofences (
  job_id BIGINT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  radius_m INT NOT NULL DEFAULT 150,
  updated_by INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_field_job_geofences_scope (workspace_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE field_webhook_deliveries ADD COLUMN request_headers TEXT NULL;
