-- resumable
-- A channel credential serves one partner and an explicitly selected inventory snapshot.
CREATE TABLE IF NOT EXISTS pm_listing_channels (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  channel VARCHAR(60) NOT NULL,
  partner VARCHAR(90) NOT NULL,
  status VARCHAR(14) NOT NULL DEFAULT 'live',
  approved_by INT NOT NULL,
  approved_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_sealed TEXT NOT NULL,
  active_slot BIGINT NOT NULL DEFAULT 0,
  revision INT NOT NULL DEFAULT 1,
  retired_at DATETIME(3) NULL,
  revoked_at DATETIME(3) NULL,
  UNIQUE KEY pm_partner_credential (token_hash),
  UNIQUE KEY pm_partner_authorization (workspace_id,project_id,channel,partner,active_slot)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_listing_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  channel_id BIGINT NOT NULL,
  property_id BIGINT NOT NULL,
  unit_id BIGINT NOT NULL,
  listing_id BIGINT NOT NULL,
  external_id CHAR(32) NOT NULL,
  content_hash CHAR(64) NOT NULL,
  disabled TINYINT NOT NULL DEFAULT 0,
  last_fetch_id BIGINT NULL,
  UNIQUE KEY pm_partner_unit (workspace_id,project_id,channel_id,unit_id),
  UNIQUE KEY pm_partner_external_id (workspace_id,project_id,channel_id,external_id)
) ENGINE=InnoDB;

-- Log the exact digest and inventory counts. No access token, receipt code or public description.
CREATE TABLE IF NOT EXISTS pm_listing_fetches (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  channel_id BIGINT NOT NULL,
  revision INT NOT NULL,
  fetched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  inventory_count INT NOT NULL,
  withdrawal_count INT NOT NULL,
  content_hash CHAR(64) NOT NULL,
  receipt_hash CHAR(64) NOT NULL,
  verified_at DATETIME(3) NULL,
  verified_by INT NULL,
  UNIQUE KEY pm_partner_receipt (workspace_id,project_id,channel_id,receipt_hash),
  KEY pm_partner_history (workspace_id,project_id,channel_id,id)
) ENGINE=InnoDB;

-- Evidence applies only to the last snapshot that included the item. Re-publication needs fresh evidence.
CREATE TABLE IF NOT EXISTS pm_listing_removals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  channel_id BIGINT NOT NULL,
  item_id BIGINT NOT NULL,
  fetch_id BIGINT NOT NULL,
  evidence VARCHAR(240) NOT NULL,
  recorded_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  recorded_by INT NOT NULL,
  UNIQUE KEY pm_partner_removal (workspace_id,project_id,channel_id,item_id,fetch_id)
) ENGINE=InnoDB;
