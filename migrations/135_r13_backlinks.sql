-- resumable
-- 135_r13_backlinks.sql (round 13 track 2, backlinks + Ahrefs parity, 2026-10-06). One file for the track:
--   item 1  backlink_imports: first-party links for OUR project domains, one row per linking page (or per linking site
--           when the export only names sites), source 'gsc' (Search Console Links export, CSV or ZIP) or 'bing' (Bing
--           Webmaster Tools GetLinkCounts/GetUrlLinks). backlink_import_batches logs each import. Workspace + project
--           scoped; a re-import of the same linking URL updates the row instead of doubling it.
--   item 3  crawl_saved_filters: named Page explorer / Link explorer filters per project (field, operator, value list).
--   item 5  crawl_pages.robots_rule (the robots.txt decision for each fetched URL), crawl_blocked (URLs the crawler did
--           NOT fetch because robots.txt disallows them), crawl_links.nofollow, crawl_resources (stylesheets each page
--           loads). Captured during the crawl itself: no extra fetch.
-- CREATE TABLE IF NOT EXISTS and one ADD COLUMN per statement, so a replay after a crash is safe (the runner skips a
-- column that already exists). InnoDB, utf8mb4. Works on MySQL 8 and MariaDB 10.11.
CREATE TABLE IF NOT EXISTS backlink_imports (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  source VARCHAR(12) NOT NULL,
  kind VARCHAR(8) NOT NULL DEFAULT 'link',
  linking_url VARCHAR(1024) NULL,
  url_hash CHAR(64) NOT NULL,
  linking_domain VARCHAR(191) NOT NULL,
  root_domain VARCHAR(191) NOT NULL,
  target_url VARCHAR(1024) NULL,
  anchor VARCHAR(255) NULL,
  links INT NULL,
  last_crawled DATE NULL,
  batch_id BIGINT NULL,
  imported_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_backlink_imports (workspace_id, project_id, source, url_hash),
  INDEX idx_backlink_imports_root (workspace_id, project_id, root_domain),
  INDEX idx_backlink_imports_at (workspace_id, project_id, imported_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS backlink_import_batches (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source VARCHAR(12) NOT NULL,
  filename VARCHAR(190) NULL,
  files VARCHAR(500) NULL,
  rows_read INT NOT NULL DEFAULT 0,
  rows_stored INT NOT NULL DEFAULT 0,
  skipped INT NOT NULL DEFAULT 0,
  imported_by INT NULL,
  imported_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_backlink_import_batches (workspace_id, project_id, imported_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crawl_saved_filters (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  name VARCHAR(120) NOT NULL,
  filters JSON NOT NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_crawl_saved_filters (workspace_id, project_id, kind, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crawl_blocked (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  crawl_id INT NOT NULL,
  url VARCHAR(1024) NOT NULL,
  url_hash CHAR(64) NOT NULL,
  rule VARCHAR(255) NULL,
  found_on VARCHAR(1024) NULL,
  via VARCHAR(12) NOT NULL DEFAULT 'link',
  noted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_crawl_blocked (crawl_id, url_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crawl_resources (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  crawl_id INT NOT NULL,
  page_url VARCHAR(1024) NOT NULL,
  resource_url VARCHAR(1024) NOT NULL,
  kind VARCHAR(8) NOT NULL DEFAULT 'css',
  internal TINYINT NOT NULL DEFAULT 0,
  INDEX idx_crawl_resources (crawl_id, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE crawl_pages ADD COLUMN robots_rule VARCHAR(255) NULL;

ALTER TABLE crawl_links ADD COLUMN nofollow TINYINT NULL;
