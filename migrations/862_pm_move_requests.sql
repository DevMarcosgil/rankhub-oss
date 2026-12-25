-- resumable
-- A resident can keep one current request per service and live portal.
-- Portal rotation deliberately leaves the prior household's proposals behind.
CREATE TABLE IF NOT EXISTS pm_move_requests (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  portal_id BIGINT NOT NULL,
  service VARCHAR(20) NOT NULL,
  requested_on DATE NOT NULL,
  requested_time CHAR(5) NOT NULL,
  proposed_on DATE NULL,
  proposed_time CHAR(5) NULL,
  state VARCHAR(20) NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY pm_move_request_one (workspace_id,project_id,property_id,lease_id,portal_id,service),
  INDEX pm_move_request_queue (workspace_id,project_id,property_id,state)
) ENGINE=InnoDB;
