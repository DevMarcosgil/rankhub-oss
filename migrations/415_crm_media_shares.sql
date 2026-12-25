-- resumable
-- GHL parity W5.6 (D-A1-056: share documents through a client portal, client upload, revoke). Additive: three new tables.
--   crm_media_shares        one share link. Its token is shown once; only its SHA-256 is stored (token_hash, src/util/token-hash.js),
--                           with the last 6 characters for the owner's list. allow_upload lets a client send files in. expires_at ends the
--                           link (default 30 days, or a date, or NULL for no expiry). revoked_at turns the link off at once; a revoked or
--                           expired link and a wrong token answer the same way.
--   crm_media_share_items   the library files one link shows.
--   crm_media_uploads       the client upload inbox: which link a client file came through, the name and note the client typed, and when
--                           staff reviewed it. Nothing here starts a workflow or makes a contact.
CREATE TABLE IF NOT EXISTS crm_media_shares (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  label VARCHAR(120) NOT NULL DEFAULT '',
  token_hash CHAR(64) NOT NULL,
  token_hint CHAR(6) NOT NULL DEFAULT '',
  allow_upload TINYINT(1) NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  UNIQUE KEY uq_crm_media_shares_token (token_hash),
  INDEX idx_crm_media_shares_project (workspace_id, project_id, created_at)
);
-- expires_at: added with IF NOT EXISTS so a database that already has the table gets it too (the migration is not merged yet).
ALTER TABLE crm_media_shares ADD COLUMN IF NOT EXISTS expires_at DATETIME(3) NULL;
CREATE TABLE IF NOT EXISTS crm_media_share_items (
  share_id BIGINT NOT NULL,
  media_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  PRIMARY KEY (share_id, media_id),
  INDEX idx_crm_media_share_items_media (media_id)
);
CREATE TABLE IF NOT EXISTS crm_media_uploads (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  share_id BIGINT NOT NULL,
  media_id BIGINT NOT NULL,
  uploader_name VARCHAR(120) NOT NULL DEFAULT '',
  note VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  reviewed_at DATETIME(3) NULL,
  INDEX idx_crm_media_uploads_share (workspace_id, project_id, share_id, created_at),
  INDEX idx_crm_media_uploads_inbox (workspace_id, project_id, reviewed_at, created_at)
);
