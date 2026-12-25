-- resumable
CREATE TABLE IF NOT EXISTS strategy_areas (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(90) NOT NULL,
  lat DECIMAL(9,6) NOT NULL,
  lon DECIMAL(9,6) NOT NULL,
  radius_km DECIMAL(6,2) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  UNIQUE KEY area_name (workspace_id,project_id,name)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS strategy_turns (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  area_id INT UNSIGNED NOT NULL,
  opened_by INT NOT NULL,
  opened_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
  review_on DATE NOT NULL,
  plan_json JSON NOT NULL,
  reviewed_by INT NULL,
  reviewed_at DATETIME(3) NULL,
  result_json JSON NULL,
  KEY area_history (workspace_id,project_id,area_id,id)
) ENGINE=InnoDB;
