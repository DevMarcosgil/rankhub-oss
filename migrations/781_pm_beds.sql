-- resumable
-- One child pm_units row per rentable bed. The parent remains a historical
-- whole unit. Disabling a split keeps lease, invoice, job and portal scopes intact.
CREATE TABLE IF NOT EXISTS pm_beds (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  parent_unit_id BIGINT NOT NULL,
  unit_id BIGINT NOT NULL,
  slot TINYINT UNSIGNED NOT NULL,
  enabled TINYINT UNSIGNED NOT NULL DEFAULT 1,
  changed_by INT NOT NULL,
  changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY pm_beds_unit (workspace_id, project_id, unit_id),
  UNIQUE KEY pm_beds_slot (workspace_id, project_id, parent_unit_id, slot),
  INDEX pm_beds_property (workspace_id, project_id, property_id, enabled)
) ENGINE=InnoDB;

-- Staff attestation of a mutual request. It never grants access between leases.
CREATE TABLE IF NOT EXISTS pm_bed_matches (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  parent_unit_id BIGINT NOT NULL,
  first_lease_id BIGINT NOT NULL,
  second_lease_id BIGINT NOT NULL,
  first_contact_id BIGINT NOT NULL,
  second_contact_id BIGINT NOT NULL,
  confirmed_by INT NOT NULL,
  confirmed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY pm_bed_matches_first (workspace_id, project_id, first_lease_id),
  UNIQUE KEY pm_bed_matches_second (workspace_id, project_id, second_lease_id),
  INDEX pm_bed_matches_room (workspace_id, project_id, property_id, parent_unit_id)
) ENGINE=InnoDB;
