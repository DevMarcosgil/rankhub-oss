-- resumable
-- Old listings and authorizations keep their original public fields.
ALTER TABLE pm_listing_feeds ADD COLUMN IF NOT EXISTS approved_city VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE pm_listing_feeds ADD COLUMN IF NOT EXISTS approved_state CHAR(2) NOT NULL DEFAULT '';
ALTER TABLE pm_listing_channels ADD COLUMN IF NOT EXISTS include_area TINYINT NOT NULL DEFAULT 0;
ALTER TABLE pm_listing_channels ADD COLUMN IF NOT EXISTS include_inquiries TINYINT NOT NULL DEFAULT 0;
ALTER TABLE pm_listing_items ADD COLUMN IF NOT EXISTS inquiry_hash CHAR(64) NOT NULL DEFAULT '';
ALTER TABLE pm_listing_items ADD INDEX IF NOT EXISTS pm_item_inquiry_hash (inquiry_hash);

-- First-touch attribution on the consented guest card. No guest details or URL stored here.
CREATE TABLE IF NOT EXISTS pm_listing_referrals (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  application_id BIGINT NOT NULL,
  channel_id BIGINT NOT NULL,
  revision INT NOT NULL,
  item_id BIGINT NOT NULL,
  listing_id BIGINT NOT NULL,
  PRIMARY KEY (workspace_id,project_id,application_id),
  KEY pm_referral_partner (workspace_id,project_id,channel_id,application_id)
) ENGINE=InnoDB;
