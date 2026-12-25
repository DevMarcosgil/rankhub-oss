-- resumable
-- Reference an exact live ownership interval, portal link and signed distribution.
-- Never persist a portal token, payment memo, document bytes or the other owners' figures.
CREATE TABLE IF NOT EXISTS pm_owner_packets (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  statement_id BIGINT NOT NULL,
  ownership_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  portal_link_id BIGINT NOT NULL,
  section_name VARCHAR(20) NOT NULL,
  with_detail TINYINT NOT NULL,
  source_digest CHAR(64) NOT NULL,
  documents_json LONGTEXT NOT NULL,
  release_on DATE NOT NULL,
  expires_on DATE NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  revoked_by INT NULL,
  first_opened_at DATETIME(3) NULL,
  INDEX idx_pm_owner_packet_list (workspace_id, project_id, property_id, statement_id, id),
  INDEX idx_pm_owner_packet_release (workspace_id, project_id, contact_id, portal_link_id, revoked_at, release_on, expires_on)
) ENGINE=InnoDB;
