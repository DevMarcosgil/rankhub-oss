-- GHL parity W5.5 (GHL-725): a saved URL redirect is now answered by the public site. Additive: one new table.
--   crm_redirect_hits  one row per redirect, visitor (hashed, never raw) and day. A repeat visit the same day adds to hits
--                      instead of adding a row, so the log is deduplicated and bounded by visitors per day.
CREATE TABLE IF NOT EXISTS crm_redirect_hits (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  redirect_id BIGINT NOT NULL,
  day DATE NOT NULL,
  visitor_hash CHAR(32) NOT NULL,
  hits INT UNSIGNED NOT NULL DEFAULT 1,
  last_hit_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (redirect_id, day, visitor_hash),
  INDEX idx_crm_redirect_hits_project (workspace_id, project_id, redirect_id, day)
);
