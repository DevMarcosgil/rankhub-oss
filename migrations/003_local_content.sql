-- RankHub phase D schema: Local (GBP snapshots, reviews, map grids, listing checks) + Content (drafts, briefs).
CREATE TABLE IF NOT EXISTS gbp_snapshots (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  data JSON NULL,
  INDEX idx_gbp_project (project_id, fetched_at)
);

CREATE TABLE IF NOT EXISTS reviews (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  review_id VARCHAR(191) NOT NULL,
  author VARCHAR(191) NULL,
  rating DECIMAL(3,1) NULL,
  text TEXT NULL,
  review_time DATETIME NULL,
  owner_answer TEXT NULL,
  reply_draft TEXT NULL,
  replied TINYINT NOT NULL DEFAULT 0,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_review (project_id, review_id)
);

CREATE TABLE IF NOT EXISTS map_rank_runs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  keyword VARCHAR(255) NOT NULL,
  grid JSON NULL,
  run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  cost DECIMAL(10,5) NOT NULL DEFAULT 0,
  INDEX idx_maprank_project (project_id, run_at)
);

CREATE TABLE IF NOT EXISTS content_docs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  kind VARCHAR(16) NOT NULL,
  title VARCHAR(255) NOT NULL,
  body MEDIUMTEXT NULL,
  meta JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_docs_ws (workspace_id, kind, created_at)
);

CREATE TABLE IF NOT EXISTS listing_checks (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  results JSON NULL,
  INDEX idx_listing_project (project_id, run_at)
);
