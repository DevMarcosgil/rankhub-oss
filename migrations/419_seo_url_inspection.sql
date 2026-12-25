-- resumable
-- SEO indexing: Search Console URL Inspection cache and per-project daily quota (flag SEO_URL_INSPECTION, default off).
-- Additive: two tables.
--   seo_url_inspections  one row per project, UTC day and URL (hashed key). Only successful answers are stored, so a
--                        reload reads this table and never calls Google again the same day.
--   seo_gsc_quota        one counter per project per UTC day. Every call to Google counts, including failed ones.
-- Read-only against Google: the API inspects a URL, it never asks Google to index it.
CREATE TABLE IF NOT EXISTS seo_url_inspections (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  day DATE NOT NULL,
  url_hash CHAR(64) NOT NULL,
  inspected_url VARCHAR(2048) NOT NULL,
  result MEDIUMTEXT NOT NULL,
  fetched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, day, url_hash)
);
CREATE TABLE IF NOT EXISTS seo_gsc_quota (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  day DATE NOT NULL,
  calls INT NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, project_id, day)
);
