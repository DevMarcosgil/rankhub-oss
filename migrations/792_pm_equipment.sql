-- resumable
-- Equipment under a property inherits its property list rather than facility page permissions.
CREATE TABLE IF NOT EXISTS pm_equipment (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  unit_id BIGINT NULL,
  asset_tag VARCHAR(80) NOT NULL,
  name VARCHAR(140) NOT NULL,
  model VARCHAR(140) NOT NULL,
  location VARCHAR(160) NOT NULL,
  task VARCHAR(500) NOT NULL,
  next_due DATE NOT NULL,
  cadence_months SMALLINT NOT NULL,
  work_order_id BIGINT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL,
  retired_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_equipment_tag (workspace_id, project_id, property_id, asset_tag),
  KEY pm_equipment_due (workspace_id, project_id, property_id, retired_at, next_due)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_equipment_events (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  equipment_id BIGINT NOT NULL,
  work_order_id BIGINT NULL,
  action VARCHAR(24) NOT NULL,
  event_date DATE NOT NULL,
  next_due DATE NOT NULL,
  summary VARCHAR(500) NOT NULL,
  vendor VARCHAR(160) NOT NULL,
  actor_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  KEY pm_equipment_history (workspace_id, project_id, property_id, equipment_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_equipment_parts (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  equipment_id BIGINT NOT NULL,
  work_order_id BIGINT NOT NULL,
  allocation_id BIGINT NOT NULL,
  draft_order_id BIGINT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_part_allocation (workspace_id, project_id, allocation_id),
  KEY pm_part_order (workspace_id, project_id, property_id, equipment_id, work_order_id)
) ENGINE=InnoDB;
