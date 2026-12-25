-- resumable
-- GHL parity W5.6 (media library, GHL-744; upload API, GHL-238). Additive: one new table, nothing existing is touched.
--   crm_media   one stored file of a project's media library: kind (image, video, audio, document, font), the name it was uploaded
--               under (display text only, it never makes a path), the type taken from the extension and checked against the first
--               bytes, size and SHA-256. The bytes sit in the shared content-addressed store (src/field/files.js), keyed by storage_key.
--               archived_at hides a file without deleting its bytes. source: staff (the page), api (a call with an API key), or client
--               (sent through a share link).
CREATE TABLE IF NOT EXISTS crm_media (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  filename VARCHAR(200) NOT NULL,
  mime VARCHAR(100) NOT NULL,
  bytes BIGINT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  storage_key VARCHAR(200) NOT NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'staff',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  INDEX idx_crm_media_project (workspace_id, project_id, archived_at, created_at)
);
