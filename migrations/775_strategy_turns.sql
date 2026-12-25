-- resumable
CREATE TABLE IF NOT EXISTS strategy_seasons (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  vertical VARCHAR(12) NOT NULL,
  revision INT UNSIGNED NOT NULL,
  season INT UNSIGNED NOT NULL,
  aim VARCHAR(24) NOT NULL,
  cash_cents BIGINT NOT NULL,
  hours_hundredths INT UNSIGNED NOT NULL,
  opened DATE NOT NULL,
  PRIMARY KEY (workspace_id,project_id,vertical)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS strategy_moves (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  vertical VARCHAR(12) NOT NULL,
  season INT UNSIGNED NOT NULL,
  play VARCHAR(48) NOT NULL,
  area_id INT UNSIGNED NULL,
  market VARCHAR(90) NOT NULL,
  reserved_cents BIGINT NOT NULL,
  reserved_hours INT NOT NULL,
  objective JSON NOT NULL,
  due DATE NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  resolution JSON NULL,
  earned TINYINT NOT NULL DEFAULT 0,
  closed_at DATETIME(3) NULL,
  KEY strategy_movement (workspace_id,project_id,vertical,season,id),
  KEY strategy_earned (workspace_id,project_id,vertical,earned,play)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS strategy_events (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  vertical VARCHAR(12) NOT NULL,
  revision INT UNSIGNED NOT NULL,
  actor_id INT NOT NULL,
  season INT UNSIGNED NOT NULL,
  action VARCHAR(16) NOT NULL,
  detail JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,vertical,revision)
) ENGINE=InnoDB;
