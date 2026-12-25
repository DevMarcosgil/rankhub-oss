-- resumable
-- Keep existing channel approvals read-only. Contact intake requires a new explicit approval.
ALTER TABLE pm_listing_feeds ADD COLUMN IF NOT EXISTS allow_inquiry TINYINT(1) NOT NULL DEFAULT 0;
