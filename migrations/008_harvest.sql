-- RankHub phase H: Assets (every deployed website and profile), cached checks, GBP audit runs.
-- Credential columns hold NAMES only, never values. One statement per block.
CREATE TABLE IF NOT EXISTS assets (
  id INT AUTO_INCREMENT PRIMARY KEY,
  slug VARCHAR(120) NOT NULL,
  name VARCHAR(191) NOT NULL,
  type VARCHAR(24) NOT NULL DEFAULT 'website',
  url VARCHAR(512) NULL,
  handle VARCHAR(255) NULL,
  cid VARCHAR(32) NULL,
  brand VARCHAR(191) NULL,
  managed_by VARCHAR(512) NULL,
  credential VARCHAR(512) NULL,
  platform VARCHAR(64) NULL,
  note TEXT NULL,
  status_flag VARCHAR(16) NOT NULL DEFAULT 'active',
  audit VARCHAR(8) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_asset_slug (slug),
  INDEX idx_asset_type (type)
);

CREATE TABLE IF NOT EXISTS asset_checks (
  id INT AUTO_INCREMENT PRIMARY KEY,
  asset_id INT NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'status',
  checked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  result JSON NULL,
  INDEX idx_asset_checks (asset_id, kind, id)
);

CREATE TABLE IF NOT EXISTS gbp_audits (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NULL,
  cid VARCHAR(32) NOT NULL,
  label VARCHAR(191) NULL,
  state VARCHAR(12) NOT NULL DEFAULT 'queued',
  started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at DATETIME NULL,
  cost_usd DECIMAL(10,5) NOT NULL DEFAULT 0,
  raw JSON NULL,
  result JSON NULL,
  error VARCHAR(500) NULL,
  INDEX idx_gbp_audits (cid, id)
);
