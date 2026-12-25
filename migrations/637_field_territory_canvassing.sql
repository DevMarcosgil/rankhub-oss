-- Wave 634 v2 (numbered 637 after 636_projects_brand_key.sql): Territory Map & Door-to-Door Canvassing
-- MariaDB 10.6+ bare ENGINE=InnoDB; zero CHARSET/COLLATE; INT workspace/project keys; BIGINT satellite keys; zero DROP

CREATE TABLE IF NOT EXISTS field_territories (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(160) NOT NULL,
  territory_kind ENUM('polygon', 'zip', 'storm_swath', 'neighborhood') NOT NULL DEFAULT 'polygon',
  boundary_geojson LONGTEXT NULL,
  assigned_user_id INT NULL,
  color_hex CHAR(7) NOT NULL DEFAULT '#1E3A8A',
  status ENUM('active', 'paused', 'archived') NOT NULL DEFAULT 'active',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_ft_ws_proj (workspace_id, project_id),
  KEY idx_ft_assigned (assigned_user_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_canvass_pins (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  territory_id BIGINT NULL,
  address_line VARCHAR(255) NOT NULL,
  city VARCHAR(120) NULL,
  state_code CHAR(2) NULL,
  postal_code VARCHAR(20) NULL,
  parcel_id VARCHAR(120) NULL,
  lat DECIMAL(10,7) NULL,
  lng DECIMAL(10,7) NULL,
  disposition ENUM('unvisited', 'not_home', 'callback', 'interested', 'appointment_set', 'customer', 'do_not_knock') NOT NULL DEFAULT 'unvisited',
  contact_id BIGINT NULL,
  job_id BIGINT NULL,
  twin_id BIGINT NULL,
  roof_measure_id BIGINT NULL,
  owner_name VARCHAR(160) NULL,
  roof_age_years INT NULL,
  last_hail_event_date DATE NULL,
  next_follow_up_at DATETIME NULL,
  last_knocked_at DATETIME NULL,
  knock_count INT NOT NULL DEFAULT 0,
  notes TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_fcp_ws_proj (workspace_id, project_id),
  KEY idx_fcp_territory (territory_id),
  KEY idx_fcp_disp (disposition),
  KEY idx_fcp_contact (contact_id),
  KEY idx_fcp_job (job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_canvass_knocks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  pin_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  disposition ENUM('not_home', 'callback', 'interested', 'appointment_set', 'customer', 'do_not_knock') NOT NULL,
  gps_lat DECIMAL(10,7) NULL,
  gps_lng DECIMAL(10,7) NULL,
  gps_verified TINYINT(1) NOT NULL DEFAULT 0,
  notes VARCHAR(500) NULL,
  knocked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_fck_ws_proj (workspace_id, project_id),
  KEY idx_fck_pin (pin_id)
) ENGINE=InnoDB;
