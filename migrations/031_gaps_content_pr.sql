-- Gap-closure lane 3 (2026-10-01): content versions, AI PR brand hub, topic search, competitor terms.

-- G46: every save of a content_docs body keeps the previous text here (newest = highest id).
CREATE TABLE IF NOT EXISTS content_doc_versions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  doc_id INT NOT NULL,
  workspace_id INT NOT NULL,
  title VARCHAR(255) NULL,
  body MEDIUMTEXT NULL,
  words INT NOT NULL DEFAULT 0,
  note VARCHAR(191) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_doc_versions (doc_id, id)
);

-- G212: brand hub (one profile per project, expert voices, press release library).
CREATE TABLE IF NOT EXISTS pr_brand_profiles (
  project_id INT PRIMARY KEY,
  workspace_id INT NOT NULL,
  name VARCHAR(191) NULL,
  website VARCHAR(191) NULL,
  industry VARCHAR(191) NULL,
  scope VARCHAR(191) NULL,
  bio TEXT NULL,
  bio_source VARCHAR(32) NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS pr_expert_voices (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  name VARCHAR(191) NOT NULL,
  role VARCHAR(191) NULL,
  topics VARCHAR(500) NULL,
  bio TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_expert_project (project_id)
);

CREATE TABLE IF NOT EXISTS pr_press_releases (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  title VARCHAR(255) NOT NULL,
  release_date DATE NULL,
  url VARCHAR(500) NULL,
  body MEDIUMTEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_release_project (project_id, release_date)
);

-- G208: AI-cited media topic searches. One search = a prompt set x engines, run by the pr_topic_search job.
CREATE TABLE IF NOT EXISTS pr_topic_searches (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  workspace_id INT NOT NULL,
  topic VARCHAR(191) NOT NULL,
  engines VARCHAR(191) NOT NULL,
  prompts JSON NULL,
  quoted_usd DECIMAL(10,4) NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'queued',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_topic_project (project_id, id)
);

CREATE TABLE IF NOT EXISTS pr_topic_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  search_id INT NOT NULL,
  engine VARCHAR(16) NOT NULL,
  model VARCHAR(64) NULL,
  prompt VARCHAR(500) NOT NULL,
  answer MEDIUMTEXT NULL,
  cited_domains JSON NULL,
  cost DECIMAL(10,5) NOT NULL DEFAULT 0,
  error VARCHAR(500) NULL,
  run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_topic_runs (search_id)
);

-- G210: topic tag on media list items.
ALTER TABLE media_list_items ADD COLUMN topic VARCHAR(191) NULL;

-- G214: competitor brand terms watched by the news_watch job next to the project's own terms.
CREATE TABLE IF NOT EXISTS pr_competitor_terms (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  term VARCHAR(191) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_competitor_term (project_id, term)
);
