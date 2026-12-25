-- resumable
-- Owner consent is versioned. Each report covers a closed UTC calendar month.
CREATE TABLE IF NOT EXISTS market_schedules (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  owner_id INT NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 0,
  render_domains JSON NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id,project_id),
  INDEX idx_market_due (enabled,workspace_id,project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS market_reports (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  report_month CHAR(7) NOT NULL,
  report_json JSON NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id,project_id,report_month)
) ENGINE=InnoDB;

-- Reserve BEFORE contacting the provider. A worker crash cannot spend twice.
CREATE TABLE IF NOT EXISTS market_render_slots (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  capture_month CHAR(7) NOT NULL,
  slot TINYINT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  capture_json JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id,project_id,capture_month,slot),
  UNIQUE KEY uq_market_domain (workspace_id,project_id,capture_month,domain)
) ENGINE=InnoDB;
