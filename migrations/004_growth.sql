-- RankHub phase E schema: AI prompt tracking, traffic watchlists, PR, social, reports, apps, magic links.
CREATE TABLE IF NOT EXISTS ai_prompts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  prompt VARCHAR(500) NOT NULL,
  engines VARCHAR(191) NOT NULL DEFAULT 'chatgpt,gemini,perplexity,claude',
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ai_prompt (project_id, prompt(191))
);

CREATE TABLE IF NOT EXISTS ai_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  prompt_id INT NULL,
  engine VARCHAR(16) NOT NULL,
  model VARCHAR(64) NULL,
  prompt VARCHAR(500) NOT NULL,
  answer MEDIUMTEXT NULL,
  mentions_brand TINYINT NOT NULL DEFAULT 0,
  mentions_domain TINYINT NOT NULL DEFAULT 0,
  cited_domains JSON NULL,
  cost DECIMAL(10,5) NOT NULL DEFAULT 0,
  error VARCHAR(500) NULL,
  run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_ai_runs_project (project_id, run_at),
  INDEX idx_ai_runs_prompt (prompt_id)
);

CREATE TABLE IF NOT EXISTS competitor_watch (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  added_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_watch (project_id, domain)
);

-- One row per watched domain per calendar month (from bulk_traffic_estimation, cached).
CREATE TABLE IF NOT EXISTS competitor_snapshots (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  month CHAR(7) NOT NULL,
  organic_etv DECIMAL(14,2) NULL,
  organic_count INT NULL,
  paid_etv DECIMAL(14,2) NULL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_snapshot (project_id, domain, month)
);

CREATE TABLE IF NOT EXISTS page_groups (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  name VARCHAR(191) NOT NULL,
  patterns TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_page_groups_project (project_id)
);

CREATE TABLE IF NOT EXISTS media_lists (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  name VARCHAR(191) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_media_lists_ws (workspace_id)
);

CREATE TABLE IF NOT EXISTS media_list_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  list_id INT NOT NULL,
  outlet VARCHAR(191) NOT NULL,
  domain VARCHAR(191) NULL,
  contact_name VARCHAR(191) NULL,
  email VARCHAR(191) NULL,
  notes VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_media_items_list (list_id)
);

CREATE TABLE IF NOT EXISTS mentions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  term VARCHAR(191) NOT NULL,
  title VARCHAR(500) NULL,
  url VARCHAR(1000) NOT NULL,
  url_hash CHAR(64) NOT NULL,
  domain VARCHAR(191) NULL,
  snippet TEXT NULL,
  published_at DATETIME NULL,
  found_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_mention (project_id, url_hash),
  INDEX idx_mentions_found (project_id, found_at)
);

CREATE TABLE IF NOT EXISTS alert_settings (
  project_id INT PRIMARY KEY,
  email VARCHAR(191) NULL,
  frequency VARCHAR(8) NOT NULL DEFAULT 'daily',
  include_mentions TINYINT NOT NULL DEFAULT 1,
  include_ranks TINYINT NOT NULL DEFAULT 1,
  last_sent_at DATETIME NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS social_posts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  channel VARCHAR(16) NOT NULL DEFAULT 'facebook',
  body TEXT NOT NULL,
  media_url VARCHAR(1000) NULL,
  scheduled_at DATETIME NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  external_id VARCHAR(191) NULL,
  error VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  published_at DATETIME NULL,
  INDEX idx_social_project (project_id, scheduled_at)
);

CREATE TABLE IF NOT EXISTS reports (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  name VARCHAR(191) NOT NULL,
  widgets JSON NULL,
  share_token CHAR(48) NOT NULL UNIQUE,
  schedule VARCHAR(8) NOT NULL DEFAULT 'none',
  recipient VARCHAR(191) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_sent_at DATETIME NULL,
  INDEX idx_reports_ws (workspace_id)
);

CREATE TABLE IF NOT EXISTS apps_enabled (
  workspace_id INT NOT NULL,
  app_key VARCHAR(48) NOT NULL,
  enabled_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, app_key)
);

CREATE TABLE IF NOT EXISTS login_tokens (
  id INT AUTO_INCREMENT PRIMARY KEY,
  token_hash CHAR(64) NOT NULL UNIQUE,
  user_id INT NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
