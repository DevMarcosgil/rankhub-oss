-- resumable
-- GoHighLevel parity W8.5 (affiliate payout settings and month anchors). Additive: two new tables, nothing existing is touched.
-- One row per project, written only by an owner or admin. With the server flag CRM_AFFILIATE_W85_ENABLED=1 unset, no row is read.
--   payout_methods       comma list of the payout methods a person may record for this project (empty = all of them).
--   require_payout_note  1 = a payout cannot be recorded until the affiliate has a "How to pay them" note.
CREATE TABLE IF NOT EXISTS crm_aff_settings (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  payout_methods VARCHAR(120) NOT NULL DEFAULT '',
  require_payout_note TINYINT NOT NULL DEFAULT 0,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id)
);
-- crm_aff_month_anchors: the day a customer's recurring campaign started, per project, campaign and customer. Written on the first
-- recurring sale, so moving a referral, denying or deleting the first commission cannot restart the month limit or the rate step.
CREATE TABLE IF NOT EXISTS crm_aff_month_anchors (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  started_at DATETIME(3) NOT NULL,
  PRIMARY KEY (workspace_id, project_id, campaign_id, contact_id)
);
