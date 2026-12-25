-- resumable
-- Internal coordination only. No portal tokens, utility account or policy data.
CREATE TABLE IF NOT EXISTS pm_move_appointments (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  service VARCHAR(20) NOT NULL,
  provider VARCHAR(100) NOT NULL,
  reference VARCHAR(80) NOT NULL,
  booked_on DATE NOT NULL,
  local_time CHAR(5) NOT NULL,
  state VARCHAR(20) NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  updated_by INT NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY pm_move_service (workspace_id,project_id,property_id,lease_id,service)
) ENGINE=InnoDB;
-- A preview never changes lease state. Each transition is delegated to the existing
-- per-lease transaction after review. Report individual outcomes and prevent replay.
CREATE TABLE IF NOT EXISTS pm_move_batches (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  kind VARCHAR(20) NOT NULL,
  state VARCHAR(20) NOT NULL DEFAULT 'review',
  plan_json LONGTEXT NOT NULL,
  results_json LONGTEXT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  decided_by INT NULL,
  decided_at DATETIME(3) NULL,
  INDEX pm_moves_history (workspace_id,project_id,property_id,id)
) ENGINE=InnoDB;
