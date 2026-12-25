-- Backlink engine (docs/BACKLINK-ENGINE.md, 2026-10-02): our own link scraper + verifier.
-- 050 avoids origin/main (<= 041), API/MCP (040), SaaS (040-045), local volume (041) and PR #8 (none).

-- Domains tracked per project: kind 'own' (our sites) or 'competitor' (the "Add competitor" list).
CREATE TABLE IF NOT EXISTS backlink_targets (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL DEFAULT 0,
  domain VARCHAR(191) NOT NULL,
  kind VARCHAR(12) NOT NULL DEFAULT 'competitor',
  label VARCHAR(191) NULL,
  vertical VARCHAR(40) NULL,
  brands JSON NULL,
  phones JSON NULL,
  seeded_from VARCHAR(191) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_bl_targets (workspace_id, project_id, domain),
  INDEX idx_bl_targets_domain (workspace_id, domain)
);

-- Candidate pages: one row per (target, candidate URL, origin), with the query/engine that found it.
CREATE TABLE IF NOT EXISTS backlink_sources (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  target VARCHAR(191) NOT NULL,
  source_url TEXT NOT NULL,
  url_hash CHAR(64) NOT NULL,
  source_domain VARCHAR(191) NOT NULL,
  origin VARCHAR(32) NOT NULL,
  query VARCHAR(255) NULL,
  engine VARCHAR(16) NULL,
  rank_pos INT NULL,
  found_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_found_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_bl_sources (workspace_id, target, url_hash, origin),
  INDEX idx_bl_sources_target (workspace_id, target)
);

-- Verified state: one row per (target, source URL). status: live | lost | mention-only | absent | blocked | error | unverified.
-- class: ok | review | spam (loosened classifier, src/backlinks/classify.js). origin: comma list of origins.
CREATE TABLE IF NOT EXISTS backlinks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  target VARCHAR(191) NOT NULL,
  source_url TEXT NOT NULL,
  url_hash CHAR(64) NOT NULL,
  source_domain VARCHAR(191) NOT NULL,
  href TEXT NULL,
  anchor VARCHAR(255) NULL,
  rel VARCHAR(40) NULL,
  http_status INT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'unverified',
  first_seen DATETIME NULL,
  last_seen DATETIME NULL,
  last_checked DATETIME NULL,
  origin VARCHAR(255) NOT NULL,
  class VARCHAR(8) NOT NULL DEFAULT 'ok',
  class_reason VARCHAR(255) NULL,
  title VARCHAR(255) NULL,
  note VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_backlinks (workspace_id, target, url_hash),
  INDEX idx_backlinks_status (workspace_id, target, status),
  INDEX idx_backlinks_domain (workspace_id, source_domain)
);

-- One row per discovery / verify / import run: what it did and what it cost.
CREATE TABLE IF NOT EXISTS backlink_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  target VARCHAR(191) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  state VARCHAR(12) NOT NULL DEFAULT 'running',
  queries INT NOT NULL DEFAULT 0,
  candidates INT NOT NULL DEFAULT 0,
  verified INT NOT NULL DEFAULT 0,
  cost_usd DECIMAL(10,4) NOT NULL DEFAULT 0,
  summary JSON NULL,
  started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at DATETIME NULL,
  INDEX idx_bl_runs (workspace_id, target, started_at)
);
