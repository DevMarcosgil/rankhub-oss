-- RankHub phase A schema: tenancy, auth, projects, keywords, data cache, usage ledger, jobs.
CREATE TABLE IF NOT EXISTS workspaces (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(191) NOT NULL,
  slug VARCHAR(64) NOT NULL UNIQUE,
  plan VARCHAR(32) NOT NULL DEFAULT 'free',
  settings JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  email VARCHAR(191) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  name VARCHAR(191) NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'owner',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_login_at DATETIME NULL,
  INDEX idx_users_ws (workspace_id)
);

CREATE TABLE IF NOT EXISTS projects (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  name VARCHAR(191) NOT NULL,
  domain VARCHAR(191) NOT NULL,
  location_code INT NOT NULL DEFAULT 2840,
  location_name VARCHAR(191) NULL,
  language_code VARCHAR(8) NOT NULL DEFAULT 'en',
  settings JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_projects_ws (workspace_id)
);

CREATE TABLE IF NOT EXISTS keywords (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  keyword VARCHAR(255) NOT NULL,
  location_code INT NOT NULL DEFAULT 2840,
  device VARCHAR(8) NOT NULL DEFAULT 'desktop',
  tags VARCHAR(255) NULL,
  volume INT NULL,
  cpc DECIMAL(8,2) NULL,
  difficulty INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_kw (project_id, keyword(150), location_code, device)
);

CREATE TABLE IF NOT EXISTS api_cache (
  cache_key CHAR(64) PRIMARY KEY,
  endpoint VARCHAR(191) NOT NULL,
  params JSON NULL,
  response LONGTEXT NOT NULL,
  cost_usd DECIMAL(10,5) NOT NULL DEFAULT 0,
  fetched_at DATETIME NOT NULL,
  ttl_days INT NOT NULL DEFAULT 7,
  INDEX idx_cache_endpoint (endpoint)
);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NULL,
  endpoint VARCHAR(191) NOT NULL,
  cost_usd DECIMAL(10,5) NOT NULL DEFAULT 0,
  cached TINYINT NOT NULL DEFAULT 0,
  ts DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_ledger_ws_ts (workspace_id, ts)
);

CREATE TABLE IF NOT EXISTS jobs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NULL,
  type VARCHAR(64) NOT NULL,
  payload JSON NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'queued',
  run_after DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  result JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_jobs_state (state, run_after)
);

CREATE TABLE IF NOT EXISTS api_keys (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  name VARCHAR(191) NOT NULL,
  prefix VARCHAR(12) NOT NULL,
  key_hash CHAR(64) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at DATETIME NULL,
  INDEX idx_apikeys_ws (workspace_id)
);

CREATE TABLE IF NOT EXISTS connectors (
  workspace_id INT NOT NULL,
  kind VARCHAR(32) NOT NULL,
  config JSON NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'disconnected',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, kind)
);
