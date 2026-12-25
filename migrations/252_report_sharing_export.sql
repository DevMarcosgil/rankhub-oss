-- SEO lane S4 (2026-10-17): reports, sharing, export.
--   view_share_links   public read-only link to a stored snapshot of any report or tool view. Only the SHA-256 of the
--                      token is stored (plus the last 6 characters as a hint); the link expires and can be revoked.
--                      The snapshot is the view as the owner saw it (cached data only, prices and internal spend
--                      stripped), so opening the link reads one row and makes no tool call and no paid call.
CREATE TABLE IF NOT EXISTS view_share_links (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  kind VARCHAR(12) NOT NULL,
  ref VARCHAR(190) NOT NULL,
  title VARCHAR(190) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_hint CHAR(6) NOT NULL,
  snapshot MEDIUMTEXT NOT NULL,
  expires_at DATETIME NOT NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at DATETIME NULL,
  views INT NOT NULL DEFAULT 0,
  last_viewed_at DATETIME NULL,
  UNIQUE KEY uq_view_share_hash (token_hash),
  INDEX idx_view_share_ws (workspace_id, revoked_at, id)
);
