-- resumable
CREATE TABLE IF NOT EXISTS pm_vacancy_tours (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  unit_id BIGINT NOT NULL,
  host_id INT NOT NULL,
  public_label VARCHAR(140) NOT NULL,
  source_key VARCHAR(20) NOT NULL,
  starts_at DATETIME NOT NULL,
  starts_on DATE NOT NULL,
  start_time CHAR(5) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_sealed TEXT NOT NULL,
  application_id BIGINT DEFAULT NULL,
  booked_at DATETIME(3) DEFAULT NULL,
  canceled_by INT DEFAULT NULL,
  canceled_at DATETIME(3) DEFAULT NULL,
  active_slot BIGINT NOT NULL DEFAULT 0,
  UNIQUE KEY pm_tour_link (token_hash),
  UNIQUE KEY pm_tour_available (workspace_id,project_id,unit_id,starts_at,active_slot),
  UNIQUE KEY pm_tour_host (workspace_id,host_id,starts_at,active_slot),
  KEY pm_tour_schedule (workspace_id,project_id,property_id,starts_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_dispatch_notes (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  request_id BIGINT NOT NULL,
  request_revision INT NOT NULL,
  reviewed_by INT NOT NULL,
  priority VARCHAR(20) NOT NULL,
  summary VARCHAR(1000) NOT NULL,
  saved_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY pm_dispatch_revision (workspace_id,project_id,request_id,request_revision)
) ENGINE=InnoDB;
