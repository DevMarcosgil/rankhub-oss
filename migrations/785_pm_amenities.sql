-- resumable
-- All times are Eastern civil minutes. One exclusive reservation per published session.
CREATE TABLE IF NOT EXISTS pm_amenities (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  name VARCHAR(100) NOT NULL,
  opens SMALLINT NOT NULL,
  closes SMALLINT NOT NULL,
  minutes SMALLINT NOT NULL,
  day_rule VARCHAR(16) NOT NULL,
  capacity SMALLINT NOT NULL,
  daily_limit SMALLINT NOT NULL,
  window_days SMALLINT NOT NULL,
  deposit_cents BIGINT NOT NULL DEFAULT 0,
  paused TINYINT NOT NULL DEFAULT 0,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY pm_amenity_name (workspace_id, project_id, property_id, name)
) ENGINE=InnoDB;

-- An active booking owns slot_key=0. Cancellations retain the row and release its session.
-- References document handling outside RankHub. These records never move money.
CREATE TABLE IF NOT EXISTS pm_amenity_bookings (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  amenity_id BIGINT NOT NULL,
  service_date DATE NOT NULL,
  starts SMALLINT NOT NULL,
  ends SMALLINT NOT NULL,
  slot_key BIGINT NOT NULL DEFAULT 0,
  kind VARCHAR(16) NOT NULL,
  event_title VARCHAR(96) NULL,
  lease_id BIGINT NULL,
  party_size SMALLINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  canceled_at DATETIME(3) NULL,
  canceled_by INT NULL,
  deposit_cents BIGINT NOT NULL DEFAULT 0,
  deposit_state VARCHAR(16) NOT NULL DEFAULT 'none',
  receipt_ref VARCHAR(80) NULL,
  received_at DATETIME(3) NULL,
  received_by INT NULL,
  refund_ref VARCHAR(80) NULL,
  returned_at DATETIME(3) NULL,
  returned_by INT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_session (workspace_id, project_id, amenity_id, service_date, starts, slot_key),
  KEY pm_my_bookings (workspace_id, project_id, property_id, lease_id, service_date),
  KEY pm_deposits (workspace_id, project_id, amenity_id, deposit_state)
) ENGINE=InnoDB;
