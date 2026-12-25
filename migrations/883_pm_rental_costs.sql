-- resumable
-- A blank field is undisclosed. Zero is an explicit owner statement.
-- These are immutable listing terms, independent of tenant balances or lease charges.
ALTER TABLE pm_listing_feeds ADD COLUMN IF NOT EXISTS required_monthly_cents INT UNSIGNED NULL;
ALTER TABLE pm_listing_feeds ADD COLUMN IF NOT EXISTS one_time_cents INT UNSIGNED NULL;
ALTER TABLE pm_listing_feeds ADD COLUMN IF NOT EXISTS refundable_deposit_cents INT UNSIGNED NULL;
ALTER TABLE pm_listing_feeds ADD COLUMN IF NOT EXISTS application_fee_cents INT UNSIGNED NULL;
