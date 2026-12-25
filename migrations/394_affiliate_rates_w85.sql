-- resumable
-- GoHighLevel parity W8.5 (affiliates: rates, limits and level-up). Additive: nullable columns only, nothing existing is touched.
-- Every column is read only when the server flag CRM_AFFILIATE_W85_ENABLED=1 is set; with the flag off these stay NULL and
-- the commission rules behave exactly as before.
--   crm_aff_campaigns.max_months          recurring commissions stop after this many calendar months from the customer's first
--                                         commission (NULL = no limit).
--   crm_aff_campaigns.step_after_months   from this many months on, a percent campaign pays step_percent_bp (NULL = no step).
--   crm_aff_campaigns.step_percent_bp     the percent (basis points) after the step.
--   crm_aff_campaigns.level_up_campaign_id  campaign an affiliate moves to once they have earned level_up_after_sales customers.
--   crm_aff_campaigns.level_up_after_sales  number of distinct customers that triggers the move (NULL = no level-up).
--   crm_aff_enrollments.rate_kind         a per-affiliate rate for this campaign: percent or flat (NULL = the campaign's rate).
--   crm_aff_enrollments.rate_percent_bp   the per-affiliate percent (basis points).
--   crm_aff_enrollments.rate_flat_cents   the per-affiliate flat amount in cents.
ALTER TABLE crm_aff_campaigns ADD COLUMN max_months INT NULL;
ALTER TABLE crm_aff_campaigns ADD COLUMN step_after_months INT NULL;
ALTER TABLE crm_aff_campaigns ADD COLUMN step_percent_bp INT NULL;
ALTER TABLE crm_aff_campaigns ADD COLUMN level_up_campaign_id BIGINT NULL;
ALTER TABLE crm_aff_campaigns ADD COLUMN level_up_after_sales INT NULL;
ALTER TABLE crm_aff_enrollments ADD COLUMN rate_kind VARCHAR(7) NULL;
ALTER TABLE crm_aff_enrollments ADD COLUMN rate_percent_bp INT NULL;
ALTER TABLE crm_aff_enrollments ADD COLUMN rate_flat_cents BIGINT NULL;
