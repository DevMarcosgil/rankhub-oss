-- resumable
-- Household permission for generic rent messages. This permission ends when the inbox revision changes.
CREATE TABLE IF NOT EXISTS pm_collection_consents (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  link_id BIGINT NOT NULL,
  channel_revision BIGINT NOT NULL,
  enabled TINYINT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY pm_rent_optin (workspace_id,project_id,property_id,lease_id,link_id)
) ENGINE=InnoDB;

-- Acknowledgments of proposed dates only. No change to contracts, invoices, fees or payment records.
CREATE TABLE IF NOT EXISTS pm_collection_events (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL,
  link_id BIGINT NULL,
  channel_revision BIGINT NULL,
  consent_revision BIGINT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  posted_on DATE NOT NULL,
  kind VARCHAR(16) NOT NULL,
  state VARCHAR(16) NOT NULL,
  oldest_doc BIGINT NULL,
  hold_until DATE NULL,
  respond_by DATE NULL,
  message_id BIGINT NULL,
  offer_json TEXT NULL,
  snapshot_hash CHAR(64) NULL,
  code_hash CHAR(64) NULL,
  responded_at DATETIME(3) NULL,
  respondent_id BIGINT NULL,
  signed_name VARCHAR(160) NULL,
  signed_hash CHAR(64) NULL,
  cleared_by INT NULL,
  cleared_at DATETIME(3) NULL,
  KEY pm_collection_history (workspace_id,project_id,property_id,lease_id,id),
  KEY pm_collection_pending (workspace_id,project_id,lease_id,state)
) ENGINE=InnoDB;
