-- RankHub phase C schema: own crawler (site audit) + rank tracking runs.
-- One statement per block; the runner splits on ';' + newline.
CREATE TABLE IF NOT EXISTS crawls (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  workspace_id INT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'queued',
  started_at DATETIME NULL,
  finished_at DATETIME NULL,
  pages_crawled INT NOT NULL DEFAULT 0,
  page_limit INT NOT NULL DEFAULT 100,
  health_score DECIMAL(5,1) NULL,
  summary JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_crawls_project (project_id, id)
);

CREATE TABLE IF NOT EXISTS crawl_pages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  crawl_id INT NOT NULL,
  url VARCHAR(1024) NOT NULL,
  url_hash CHAR(64) NOT NULL,
  final_url VARCHAR(1024) NULL,
  status INT NULL,
  error VARCHAR(255) NULL,
  ttfb_ms INT NULL,
  bytes INT NULL,
  content_type VARCHAR(100) NULL,
  redirect_chain JSON NULL,
  title VARCHAR(1024) NULL,
  meta_description TEXT NULL,
  h1_count INT NOT NULL DEFAULT 0,
  h1 TEXT NULL,
  word_count INT NOT NULL DEFAULT 0,
  canonical VARCHAR(1024) NULL,
  noindex TINYINT NOT NULL DEFAULT 0,
  viewport TINYINT NOT NULL DEFAULT 0,
  lang VARCHAR(16) NULL,
  hreflang JSON NULL,
  images INT NOT NULL DEFAULT 0,
  images_no_alt INT NOT NULL DEFAULT 0,
  http_links INT NOT NULL DEFAULT 0,
  mixed_content INT NOT NULL DEFAULT 0,
  structured_data TINYINT NOT NULL DEFAULT 0,
  too_large TINYINT NOT NULL DEFAULT 0,
  depth INT NOT NULL DEFAULT 0,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_crawl_page (crawl_id, url_hash)
);

CREATE TABLE IF NOT EXISTS crawl_links (
  id INT AUTO_INCREMENT PRIMARY KEY,
  crawl_id INT NOT NULL,
  from_url VARCHAR(1024) NOT NULL,
  to_url VARCHAR(1024) NOT NULL,
  internal TINYINT NOT NULL DEFAULT 0,
  INDEX idx_links_crawl (crawl_id)
);

CREATE TABLE IF NOT EXISTS crawl_issues (
  id INT AUTO_INCREMENT PRIMARY KEY,
  crawl_id INT NOT NULL,
  rule_id VARCHAR(48) NOT NULL,
  severity VARCHAR(8) NOT NULL,
  url VARCHAR(1024) NOT NULL,
  detail VARCHAR(512) NULL,
  INDEX idx_issues_crawl (crawl_id, rule_id)
);

CREATE TABLE IF NOT EXISTS crawl_queue (
  id INT AUTO_INCREMENT PRIMARY KEY,
  crawl_id INT NOT NULL,
  url VARCHAR(1024) NOT NULL,
  url_hash CHAR(64) NOT NULL,
  depth INT NOT NULL DEFAULT 0,
  state VARCHAR(12) NOT NULL DEFAULT 'queued',
  source VARCHAR(12) NOT NULL DEFAULT 'link',
  UNIQUE KEY uq_queue_url (crawl_id, url_hash),
  INDEX idx_queue_state (crawl_id, state, id)
);

CREATE TABLE IF NOT EXISTS rank_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  run_date DATE NOT NULL,
  keyword_id INT NOT NULL,
  keyword VARCHAR(255) NOT NULL,
  location_code INT NOT NULL DEFAULT 2840,
  device VARCHAR(8) NOT NULL DEFAULT 'desktop',
  position INT NULL,
  rank_absolute INT NULL,
  url VARCHAR(1024) NULL,
  serp_features JSON NULL,
  top10 JSON NULL,
  cost_usd DECIMAL(10,5) NOT NULL DEFAULT 0,
  cached TINYINT NOT NULL DEFAULT 0,
  checked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_rank_run (keyword_id, run_date),
  INDEX idx_rank_runs_project (project_id, run_date)
);
