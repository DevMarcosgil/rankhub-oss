-- RankHub lane B: dedicated Ads history table (replaces the content_docs 'ads-snap' snapshot hack),
-- GSC links CSV import log, AI run provenance. link_rows (006) carries the imported rows with source 'gsc'.
CREATE TABLE IF NOT EXISTS ads_history (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  kind VARCHAR(8) NOT NULL DEFAULT 'search',
  domain VARCHAR(191) NOT NULL,
  location_code INT NULL,
  paid_keywords INT NOT NULL DEFAULT 0,
  ads_captured INT NOT NULL DEFAULT 0,
  cost DECIMAL(10,5) NOT NULL DEFAULT 0,
  cached TINYINT NOT NULL DEFAULT 0,
  meta JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_ads_history (workspace_id, kind, domain, id)
);

INSERT INTO ads_history (workspace_id, project_id, kind, domain, location_code, paid_keywords, ads_captured, cost, cached, meta, created_at)
  SELECT workspace_id, project_id, 'search', title, JSON_EXTRACT(meta, '$.location'), COALESCE(JSON_LENGTH(JSON_EXTRACT(meta, '$.paidKw')), 0), COALESCE(JSON_LENGTH(JSON_EXTRACT(meta, '$.ads')), 0), COALESCE(JSON_EXTRACT(meta, '$.cost'), 0), 0, meta, created_at
  FROM content_docs WHERE kind = 'ads-snap';

DELETE FROM content_docs WHERE kind = 'ads-snap';

CREATE TABLE IF NOT EXISTS link_imports (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  source VARCHAR(24) NOT NULL DEFAULT 'gsc',
  filename VARCHAR(191) NULL,
  rows_read INT NOT NULL DEFAULT 0,
  rows_stored INT NOT NULL DEFAULT 0,
  skipped INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_link_imports (workspace_id, domain, id)
);

ALTER TABLE ai_runs ADD COLUMN via VARCHAR(16) NULL;

ALTER TABLE ai_runs ADD COLUMN cited_urls JSON NULL;
