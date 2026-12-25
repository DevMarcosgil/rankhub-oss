-- resumable
-- Association members are separate from fractional ownership of the whole property.
-- Each active owner slot is a unit id. Each voting slot is a contact id within the panel.
-- A retired slot uses the negative row id to retain historical office and lot assignments.
CREATE TABLE IF NOT EXISTS pm_association_members (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  unit_id BIGINT NULL,
  contact_id BIGINT NOT NULL,
  member_name VARCHAR(255) NOT NULL,
  member_role VARCHAR(20) NOT NULL,
  panel VARCHAR(16) NOT NULL,
  active_slot BIGINT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL,
  ended_by INT NULL,
  ended_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_assoc_member_slot (workspace_id, project_id, property_id, panel, active_slot)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_association_cases (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  token CHAR(36) NOT NULL,
  kind VARCHAR(20) NOT NULL,
  title VARCHAR(160) NOT NULL,
  description TEXT NOT NULL,
  due_on DATE NOT NULL,
  amount_cents BIGINT NULL,
  cycles SMALLINT NOT NULL,
  owner_ids TEXT NOT NULL,
  panel VARCHAR(16) NOT NULL,
  status VARCHAR(20) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_assoc_case_token (workspace_id, project_id, property_id, token),
  KEY pm_assoc_case_status (workspace_id, project_id, property_id, status, due_on)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_association_ballots (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  case_id BIGINT NOT NULL,
  member_id BIGINT NOT NULL,
  choice VARCHAR(12) NULL,
  recorded_by INT NULL,
  recorded_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_assoc_voter (workspace_id, project_id, property_id, case_id, member_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_association_charges (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  unit_id BIGINT NOT NULL,
  member_id BIGINT NOT NULL,
  case_id BIGINT NOT NULL,
  billing_slot BIGINT NOT NULL,
  period_key CHAR(7) NOT NULL,
  due_on DATE NOT NULL,
  amount_cents BIGINT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_assoc_due_period (workspace_id, project_id, property_id, unit_id, period_key, billing_slot)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_association_receipts (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  charge_id BIGINT NOT NULL,
  receipt_ref VARCHAR(100) NOT NULL,
  received_on DATE NOT NULL,
  amount_cents BIGINT NOT NULL,
  recorded_by INT NOT NULL,
  recorded_at DATETIME(3) NOT NULL,
  reversed_by INT NULL,
  reversed_at DATETIME(3) NULL,
  reversal_reason VARCHAR(500) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_assoc_receipt_ref (workspace_id, project_id, property_id, receipt_ref),
  KEY pm_assoc_receipts (workspace_id, project_id, property_id, charge_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_association_events (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  case_id BIGINT NOT NULL,
  actor_id INT NOT NULL,
  event_name VARCHAR(60) NOT NULL,
  note VARCHAR(1000) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  KEY pm_assoc_events (workspace_id, project_id, property_id, case_id, id)
) ENGINE=InnoDB;
