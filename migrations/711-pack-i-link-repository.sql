CREATE TABLE IF NOT EXISTS va_link_domains (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  domain_name VARCHAR(160) NOT NULL,
  domain_role VARCHAR(32) NOT NULL DEFAULT 'owned',
  referring_pages_count INT NOT NULL DEFAULT 0,
  coverage_label VARCHAR(64) NOT NULL DEFAULT 'partial_seed',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_link_dom_ws (workspace_id, domain_name)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_link_scan_runs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  source_provider VARCHAR(48) NOT NULL DEFAULT 'dataforseo_firecrawl',
  domains_scanned INT NOT NULL DEFAULT 0,
  links_appended INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_link_runs_ws (workspace_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_link_edges (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  scan_run_id BIGINT UNSIGNED NOT NULL,
  source_url VARCHAR(255) NOT NULL,
  target_url VARCHAR(255) NOT NULL,
  anchor_text VARCHAR(200) NULL,
  rel_attributes VARCHAR(64) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  first_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_link_edges_ws_target (workspace_id, target_url)
) ENGINE=InnoDB;
