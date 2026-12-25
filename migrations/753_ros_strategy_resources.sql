-- resumable
-- Holds are advisory. The project resource board never posts or edits Books movements.
CREATE TABLE IF NOT EXISTS ros_resource_profiles (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  resource_key VARCHAR(48) NOT NULL,
  skills VARCHAR(240) NOT NULL DEFAULT '',
  paused TINYINT NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, project_id, resource_key)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ros_supply_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  sku VARCHAR(64) NOT NULL,
  name VARCHAR(120) NOT NULL,
  unit VARCHAR(24) NOT NULL,
  on_hand_milli BIGINT NOT NULL,
  minimum_milli BIGINT NOT NULL,
  UNIQUE KEY uq_ros_supply_sku (workspace_id, project_id, sku)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ros_resource_allocations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  resource_key VARCHAR(48) NOT NULL,
  territory VARCHAR(80) NOT NULL,
  name VARCHAR(160) NOT NULL,
  unit VARCHAR(24) NOT NULL,
  quantity_milli BIGINT NOT NULL,
  status VARCHAR(16) NOT NULL,
  note VARCHAR(240) NOT NULL DEFAULT '',
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  closed_at DATETIME(3) NULL,
  INDEX idx_ros_resource_status (workspace_id, project_id, closed_at, id)
) ENGINE=InnoDB;

-- Append-only journal. Its last revision also guards against stale or repeated form submits.
CREATE TABLE IF NOT EXISTS ros_resource_changes (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  revision BIGINT NOT NULL,
  actor_id INT NOT NULL,
  action VARCHAR(16) NOT NULL,
  resource_key VARCHAR(48) NOT NULL,
  allocation_id BIGINT NULL,
  delta_milli BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, revision)
) ENGINE=InnoDB;
