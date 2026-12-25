-- RankHub phase G: Discoveries log mirrored from docs/DISCOVERIES.md (Reports > Discoveries).
-- `status` is the file's column (re-synced at boot); `app_status` is what someone set in the app
-- and is never overwritten by a sync. Effective status = COALESCE(app_status, status).
CREATE TABLE IF NOT EXISTS discoveries (
  id VARCHAR(12) PRIMARY KEY,
  date DATE NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'data',
  discovery TEXT NULL,
  source VARCHAR(255) NULL,
  action TEXT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'open',
  app_status VARCHAR(16) NULL,
  commit_hash VARCHAR(64) NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
