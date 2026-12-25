-- resumable
-- One entry per external ID in a response. No credentials, descriptions, free text or renter data.
-- A withdrawal references the last inclusion, even after a replacement was approved.
CREATE TABLE IF NOT EXISTS pm_listing_deliveries (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  channel_id BIGINT NOT NULL,
  fetch_id BIGINT NOT NULL,
  item_id BIGINT NOT NULL,
  listing_id BIGINT NULL,
  included_fetch_id BIGINT NOT NULL,
  outcome VARCHAR(12) NOT NULL DEFAULT '',
  reported_at DATETIME(3) NULL,
  PRIMARY KEY (workspace_id,project_id,channel_id,fetch_id,item_id),
  KEY pm_results (workspace_id,project_id,channel_id,item_id,reported_at)
) ENGINE=InnoDB;
