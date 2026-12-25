-- resumable
-- All catalogs before this migration were JSON. Both formats use the same authorization and receipts.
ALTER TABLE pm_listing_fetches ADD COLUMN IF NOT EXISTS payload_format VARCHAR(5) NOT NULL DEFAULT 'json';

-- Append one staff observation per decision. Keep the exact offer, partner ID and fetch even after replacement.
CREATE TABLE IF NOT EXISTS pm_listing_checks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  channel_id BIGINT NOT NULL,
  item_id BIGINT NOT NULL,
  listing_id BIGINT NOT NULL,
  external_id CHAR(32) NOT NULL,
  offer_hash CHAR(64) NOT NULL,
  revision INT NOT NULL,
  fetch_id BIGINT NOT NULL,
  previous_id BIGINT NOT NULL DEFAULT 0,
  outcome VARCHAR(16) NOT NULL,
  discrepancy VARCHAR(16) NOT NULL DEFAULT '',
  public_url VARCHAR(400) NOT NULL DEFAULT '',
  evidence VARCHAR(100) NOT NULL,
  checked_by INT NOT NULL,
  checked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  review_at DATETIME(3) NOT NULL,
  UNIQUE KEY pm_check_successor (workspace_id,project_id,channel_id,item_id,previous_id),
  KEY pm_check_history (workspace_id,project_id,channel_id,item_id,id)
) ENGINE=InnoDB;
