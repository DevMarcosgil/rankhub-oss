-- resumable
-- The latest entry per resource is the current care record. Earlier entries
-- remain immutable. Field retains its vehicle fields and equipment register.
CREATE TABLE IF NOT EXISTS ros_fleet_log (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  revision BIGINT NOT NULL,
  resource_key VARCHAR(48) NOT NULL,
  actor_id INT NOT NULL,
  action VARCHAR(16) NOT NULL,
  occurred_on DATE NOT NULL,
  miles INT NULL,
  hours_tenths INT NULL,
  last_read_on DATE NULL,
  insurance DATE NULL,
  registration DATE NULL,
  out_reason VARCHAR(240) NOT NULL DEFAULT '',
  title VARCHAR(120) NOT NULL DEFAULT '',
  note VARCHAR(240) NOT NULL DEFAULT '',
  vendor VARCHAR(100) NOT NULL DEFAULT '',
  cost_cents BIGINT NULL,
  plan_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, revision),
  INDEX idx_fleet_resource (workspace_id, project_id, resource_key, revision)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ros_fleet_plans (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  resource_key VARCHAR(48) NOT NULL,
  title VARCHAR(120) NOT NULL,
  every_days INT NULL,
  every_miles INT NULL,
  every_tenths INT NULL,
  due_on DATE NULL,
  due_miles INT NULL,
  due_tenths INT NULL,
  last_service_on DATE NULL,
  closed_at DATETIME(3) NULL,
  INDEX idx_fleet_plans (workspace_id, project_id, closed_at, resource_key)
) ENGINE=InnoDB;
