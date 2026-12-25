-- RankHub phase G (lane A): domain history for the trend chart, Growth report and
-- Compare Domains trend. One row per domain × location × day; the Labs history backfill
-- writes one row per month (source labs_history), every fresh domain_rank_overview fetch
-- writes today's row (labs_overview), every fresh backlinks/summary fetch fills the link
-- columns (backlinks_summary). Nothing here is estimated: a NULL column was not fetched.
CREATE TABLE IF NOT EXISTS domain_snapshots (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NULL,
  domain VARCHAR(191) NOT NULL,
  location_code INT NOT NULL DEFAULT 2840,
  snapshot_date DATE NOT NULL,
  organic_keywords INT NULL,
  organic_etv DECIMAL(14,2) NULL,
  paid_keywords INT NULL,
  paid_etv DECIMAL(14,2) NULL,
  pos_1 INT NULL,
  pos_2_3 INT NULL,
  pos_4_10 INT NULL,
  pos_11_20 INT NULL,
  pos_21_50 INT NULL,
  pos_51_100 INT NULL,
  referring_domains INT NULL,
  backlinks BIGINT NULL,
  authority TINYINT NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'labs_overview',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_domain_snapshot (domain, location_code, snapshot_date),
  INDEX idx_domain_snapshots_ws (workspace_id, domain)
);

-- Per-page history for Top Pages "Traffic Δ" (current etv minus the latest earlier row
-- of the same page). Written on every fresh relevant_pages fetch; api_cache cannot serve
-- this because REPLACE overwrites the previous response.
CREATE TABLE IF NOT EXISTS page_snapshots (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NULL,
  domain VARCHAR(191) NOT NULL,
  location_code INT NOT NULL DEFAULT 2840,
  snapshot_date DATE NOT NULL,
  page VARCHAR(1024) NOT NULL,
  page_hash CHAR(40) NOT NULL,
  organic_etv DECIMAL(14,2) NULL,
  organic_keywords INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_page_snapshot (domain, location_code, snapshot_date, page_hash),
  INDEX idx_page_snapshots_domain (domain, location_code, snapshot_date)
);
