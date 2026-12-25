-- Lane 9 (2026-10-01): GBP edit monitor, Map Rank multi-city grids, review competitor comparison,
-- AI-cited media pitch angles. Handoff gaps 6-9 of the 10/01 Semrush trial walk.

-- Gap 6: one normalized snapshot per my_business_info fetch (page Fetch, weekly job), diffed field by field.
CREATE TABLE IF NOT EXISTS gbp_monitor_snapshots (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  gbp_snapshot_id INT NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'page',
  data JSON NOT NULL,
  cost DECIMAL(10,5) NOT NULL DEFAULT 0,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_gbp_monitor_snapshots (project_id, id)
);

CREATE TABLE IF NOT EXISTS gbp_changes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  snapshot_id INT NOT NULL,
  prev_snapshot_id INT NOT NULL,
  field VARCHAR(40) NOT NULL,
  label VARCHAR(80) NOT NULL,
  old_value TEXT NULL,
  new_value TEXT NULL,
  detail VARCHAR(500) NULL,
  severity VARCHAR(8) NOT NULL DEFAULT 'edit',
  detected_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed TINYINT NOT NULL DEFAULT 0,
  reviewed_by INT NULL,
  INDEX idx_gbp_changes (project_id, detected_at)
);

-- "We changed this": owner edits made in the Google Business Profile app, logged by hand so the monitor
-- can tell our own edits from Google's or a user's suggestion.
CREATE TABLE IF NOT EXISTS gbp_own_changes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  workspace_id INT NOT NULL,
  field VARCHAR(40) NOT NULL,
  new_value TEXT NULL,
  note VARCHAR(500) NULL,
  changed_at DATETIME NOT NULL,
  user_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_gbp_own_changes (project_id, changed_at)
);

CREATE TABLE IF NOT EXISTS gbp_monitor_schedules (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  business VARCHAR(255) NULL,
  cid VARCHAR(40) NULL,
  est_cost DECIMAL(10,5) NOT NULL DEFAULT 0,
  active TINYINT NOT NULL DEFAULT 1,
  next_run_at DATETIME NULL,
  last_run_at DATETIME NULL,
  last_snapshot_id INT NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_gbp_monitor_schedule (project_id)
);

-- Gap 7: several grid configs per project (city centre + size + keyword). Configs only; results stay in
-- map_rank_runs, now tagged with the grid they came from.
CREATE TABLE IF NOT EXISTS map_rank_grids (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  label VARCHAR(100) NOT NULL,
  city VARCHAR(100) NULL,
  lat DECIMAL(10,6) NOT NULL,
  lon DECIMAL(10,6) NOT NULL,
  grid_n INT NOT NULL DEFAULT 3,
  radius_km DECIMAL(6,2) NOT NULL DEFAULT 2,
  keyword VARCHAR(255) NOT NULL,
  is_default TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_map_rank_grids (project_id, id)
);

ALTER TABLE map_rank_runs ADD COLUMN grid_id INT NULL;
ALTER TABLE map_rank_schedules ADD COLUMN grid_id INT NULL;

-- Gap 8 (G101): a rival's recent reviews, fetched on an explicit priced Run, reused for 7 days.
CREATE TABLE IF NOT EXISTS local_rival_reviews (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  rival_key VARCHAR(191) NOT NULL,
  name VARCHAR(255) NULL,
  cid VARCHAR(40) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'queued',
  reviews_count INT NULL,
  rating DECIMAL(3,2) NULL,
  fetched INT NULL,
  last30 INT NULL,
  oldest DATETIME NULL,
  newest DATETIME NULL,
  error VARCHAR(500) NULL,
  cost DECIMAL(10,5) NOT NULL DEFAULT 0,
  job_id INT NULL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_local_rival_reviews (project_id, rival_key)
);

-- Gap 9: one-line pitch angle per cited outlet and topic (Claude, drafted on an explicit click).
CREATE TABLE IF NOT EXISTS pr_pitch_angles (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  topic VARCHAR(191) NOT NULL,
  angle VARCHAR(600) NOT NULL,
  model VARCHAR(80) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pr_pitch_angles (project_id, domain, topic)
);
