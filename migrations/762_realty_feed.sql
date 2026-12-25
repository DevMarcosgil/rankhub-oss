-- resumable
-- Private Spark replication state. Only an exhausted, validated source advances the checkpoint.
CREATE TABLE IF NOT EXISTS ros_realty_feed (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  zip_codes VARCHAR(60) NOT NULL,
  request_id CHAR(36) NULL,
  started_at DATETIME(3) NOT NULL,
  phase VARCHAR(12) NOT NULL,
  credential_digest CHAR(64) NULL,
  last_success DATETIME(3) NULL,
  earliest_sale DATE NULL,
  page_count INT NOT NULL DEFAULT 0,
  record_count INT NOT NULL DEFAULT 0,
  excluded INT NOT NULL DEFAULT 0,
  removed INT NOT NULL DEFAULT 0,
  holds_json LONGTEXT NULL,
  PRIMARY KEY (workspace_id, project_id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS ros_realty_stock (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  zcta CHAR(5) NOT NULL,
  vintage SMALLINT NOT NULL,
  housing_units INT NOT NULL,
  moe INT NULL,
  area_lat DECIMAL(5,2) NULL,
  area_lon DECIMAL(5,2) NULL,
  confirmed_by INT NOT NULL,
  confirmed_at DATETIME(3) NOT NULL,
  PRIMARY KEY (workspace_id, project_id, zcta, vintage)
) ENGINE=InnoDB;
