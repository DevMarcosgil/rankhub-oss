-- Lane A: Site Audit depth (thematic cards, AI search health, robots diff, sitemap diff, markup, JS impact).
ALTER TABLE crawl_pages ADD COLUMN jsonld_types JSON NULL;
ALTER TABLE crawl_pages ADD COLUMN jsonld_invalid INT NOT NULL DEFAULT 0;
ALTER TABLE crawl_pages ADD COLUMN h2_count INT NOT NULL DEFAULT 0;
ALTER TABLE crawl_pages ADD COLUMN question_headings INT NOT NULL DEFAULT 0;
ALTER TABLE crawl_pages ADD COLUMN load_ms INT NULL;
ALTER TABLE crawls ADD COLUMN robots_txt MEDIUMTEXT NULL;
ALTER TABLE crawls ADD COLUMN sitemap_urls LONGTEXT NULL;
CREATE TABLE IF NOT EXISTS audit_probes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  crawl_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL,
  result JSON NULL,
  cost_usd DECIMAL(10,5) NOT NULL DEFAULT 0,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_probe_crawl (crawl_id, kind)
);
