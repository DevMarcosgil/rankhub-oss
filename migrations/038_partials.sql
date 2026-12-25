-- 038 (2026-10-02): partial-rows lane. Listing Management keeps the listing URLs we know per directory,
-- so the directory table is the full list with a status per site, not only what Google showed.
CREATE TABLE IF NOT EXISTS listing_urls (
  project_id INT NOT NULL,
  directory VARCHAR(80) NOT NULL,
  url VARCHAR(500) NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (project_id, directory)
);
