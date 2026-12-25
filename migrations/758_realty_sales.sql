-- resumable
-- One authorized source per project. A reset retains only an anti-replay revision.
CREATE TABLE IF NOT EXISTS ros_realty_sources (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  version CHAR(36) NOT NULL,
  source_label VARCHAR(120) NULL,
  authorized_by INT NULL,
  authorized_at DATETIME(3) NULL,
  expires_on DATE NULL,
  names_licensed TINYINT NOT NULL DEFAULT 0,
  coverage_json TEXT NULL,
  PRIMARY KEY (workspace_id,project_id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS ros_realty_observations (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  listing_hash CHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  snapshot_month CHAR(7) NOT NULL,
  as_of DATE NOT NULL,
  area_name VARCHAR(100) NOT NULL,
  area_lat DECIMAL(5,2) NULL,
  area_lon DECIMAL(5,2) NULL,
  housing_units INT NULL,
  listing_status VARCHAR(12) NOT NULL,
  list_date DATE NOT NULL,
  close_date DATE NULL,
  days_on_market INT NULL,
  list_price_cents BIGINT NULL,
  close_price_cents BIGINT NULL,
  list_office VARCHAR(120) NULL,
  buy_office VARCHAR(120) NULL,
  list_agent VARCHAR(120) NULL,
  buy_agent VARCHAR(120) NULL,
  PRIMARY KEY (workspace_id,project_id,listing_hash,snapshot_month),
  INDEX idx_realty_period (workspace_id,project_id,snapshot_month,as_of),
  INDEX idx_realty_close (workspace_id,project_id,close_date)
) ENGINE=InnoDB;
