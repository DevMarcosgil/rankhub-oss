-- 527 (GHL parity Wave 3, Batch P — portal + courses + affiliates, 2026-11-30): the storage the Batch P rows need.
-- Everything additive + idempotent; no existing column is changed and no row is rewritten. Every new feature reads
-- these only behind its own default-off CRM_* flag, so applying this migration alone changes no behaviour.
--   mem_lessons.site_page_id + thumbnail_url   GHL-214 (a lesson that shows one of the project's site pages),
--                                              D-A4-107 (a thumbnail per lesson, shown in the course outline).
--   mem_courses.auto_next + in_order           D-A4-108 (go to the next lesson after finishing one; lessons in order).
--   mem_lesson_captions                        D-A4-102 (caption tracks for a video lesson: language, label, WebVTT).
--   mem_cert_templates.layout_json/frame/signature_url
--                                              D-A4-112 (positioned layout for a certificate design) and
--                                              D-A2-108 (frame style + a signature image on the design).
--   mem_members.invited_at                     S-082 (when the member was last sent a portal invite).
--   mem_settings.login_image_url/signin_email  S-088 (image on the member sign-in page), S-091 (the switch for the
--                                              member-requested emailed sign-in link; staff-made links always work).
--   mem_settings.chat_widget_id                D-A4-142 (the one chat widget the member pages load).
--   mem_settings.booking_calendar_id           GHL-730 (the calendar members book on from the portal).
--   mem_settings.app_billing                   D-A4-144 (the portal Billing area switch, beside the W8.4 app switches).
--   mem_settings.notice_/fileshare_ subject+body S-216 (the editable words of the notice email and the file-shared email).
--   mem_push_subscriptions                     GHL-230 (a member's web-push devices for portal notices).
--   mem_member_prefs                           D-A4-146 (per-member notice preferences; the preferences table of D-A4-138).
--   mem_group_live                             GHL-225 (a live video session in a community group: a Zoom meeting
--                                              made through the existing integration, or a pasted meeting link).
--   site_domains.portal                        S-086 (a verified domain assigned to the member portal instead of a site).
--   crm_contact_files.shared_with_member/shared_at/member_upload
--                                              D-A4-143 (a contact file shared with the member; a file the member uploaded).
--   crm_aff_campaigns.tier_percent_bp          D-A5-071 (the second-tier rate: a percent of a sub-affiliate's commission).
--   crm_affiliates.parent_affiliate_id         D-A5-071 (the affiliate who recruited this one).
--   crm_affiliates.tax_form_key/name/at        D-A5-078 (the tax form the affiliate uploaded, staff-only download).
--   crm_aff_enrollments.tier_rate_bp           D-A5-073 (a per-affiliate override of the tier rate).
--   crm_aff_product_rates                      D-A5-070 (a campaign's rate for one product or price).
--   crm_aff_product_overrides                  D-A5-073 (an enrollment's own rate for one product or price).
--   crm_aff_referrals.stopped_at               GHL-315 (a referred customer stopped: no new commissions, earned stay).
--   crm_aff_campaign_media                     D-A5-083 (banners and files a campaign offers its affiliates).
--   crm_aff_settings.require_tax_form          D-A5-078 (no payout until a tax form is on file).
--   crm_aff_commissions.tier_of                D-A5-071 (the sub-affiliate commission a tier commission pays on).
ALTER TABLE mem_lessons ADD COLUMN IF NOT EXISTS site_page_id BIGINT NULL;
ALTER TABLE mem_lessons ADD COLUMN IF NOT EXISTS thumbnail_url VARCHAR(500) NULL;
ALTER TABLE mem_courses ADD COLUMN IF NOT EXISTS auto_next TINYINT NOT NULL DEFAULT 0;
ALTER TABLE mem_courses ADD COLUMN IF NOT EXISTS in_order TINYINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS mem_lesson_captions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  lesson_id BIGINT NOT NULL,
  language VARCHAR(40) NOT NULL DEFAULT '',
  label VARCHAR(80) NOT NULL DEFAULT '',
  vtt MEDIUMTEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_lesson_caption (workspace_id, lesson_id, language),
  INDEX idx_mem_lesson_captions (workspace_id, project_id, lesson_id)
);
ALTER TABLE mem_cert_templates ADD COLUMN IF NOT EXISTS layout_json MEDIUMTEXT NULL;
ALTER TABLE mem_cert_templates ADD COLUMN IF NOT EXISTS frame VARCHAR(20) NULL;
ALTER TABLE mem_cert_templates ADD COLUMN IF NOT EXISTS signature_url VARCHAR(500) NULL;
ALTER TABLE mem_members ADD COLUMN IF NOT EXISTS invited_at DATETIME(3) NULL;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS login_image_url VARCHAR(500) NULL;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS signin_email TINYINT NOT NULL DEFAULT 1;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS chat_widget_id BIGINT NULL;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS booking_calendar_id BIGINT NULL;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS app_billing TINYINT NOT NULL DEFAULT 0;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS notice_subject VARCHAR(160) NULL;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS notice_body VARCHAR(2000) NULL;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS fileshare_subject VARCHAR(160) NULL;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS fileshare_body VARCHAR(2000) NULL;
CREATE TABLE IF NOT EXISTS mem_push_subscriptions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  member_id BIGINT NOT NULL,
  endpoint_hash CHAR(64) NOT NULL,
  endpoint VARCHAR(1000) NOT NULL,
  p256dh VARCHAR(200) NOT NULL,
  auth VARCHAR(100) NOT NULL,
  user_agent VARCHAR(200) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_push_sub (workspace_id, member_id, endpoint_hash),
  INDEX idx_mem_push_subs (workspace_id, project_id, member_id)
);
CREATE TABLE IF NOT EXISTS mem_member_prefs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  member_id BIGINT NOT NULL,
  prefs_json MEDIUMTEXT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_member_prefs (workspace_id, member_id),
  INDEX idx_mem_member_prefs (workspace_id, project_id, member_id)
);
CREATE TABLE IF NOT EXISTS mem_group_live (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  group_id BIGINT NOT NULL,
  title VARCHAR(160) NOT NULL DEFAULT '',
  meeting_url VARCHAR(1000) NOT NULL,
  created_by INT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ended_at DATETIME(3) NULL,
  INDEX idx_mem_group_live (workspace_id, project_id, group_id, ended_at)
);
ALTER TABLE site_domains ADD COLUMN IF NOT EXISTS portal TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_contact_files ADD COLUMN IF NOT EXISTS shared_with_member TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_contact_files ADD COLUMN IF NOT EXISTS shared_at DATETIME(3) NULL;
ALTER TABLE crm_contact_files ADD COLUMN IF NOT EXISTS member_upload TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_aff_campaigns ADD COLUMN IF NOT EXISTS tier_percent_bp INT NULL;
ALTER TABLE crm_affiliates ADD COLUMN IF NOT EXISTS parent_affiliate_id BIGINT NULL;
ALTER TABLE crm_affiliates ADD COLUMN IF NOT EXISTS tax_form_key VARCHAR(160) NULL;
ALTER TABLE crm_affiliates ADD COLUMN IF NOT EXISTS tax_form_name VARCHAR(200) NULL;
ALTER TABLE crm_affiliates ADD COLUMN IF NOT EXISTS tax_form_at DATETIME(3) NULL;
ALTER TABLE crm_aff_enrollments ADD COLUMN IF NOT EXISTS tier_rate_bp INT NULL;
CREATE TABLE IF NOT EXISTS crm_aff_product_rates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id BIGINT NOT NULL,
  product_id BIGINT NULL,
  price_id BIGINT NULL,
  rate_kind VARCHAR(8) NOT NULL DEFAULT 'percent',
  percent_bp INT NULL,
  flat_cents BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_aff_product_rate (workspace_id, campaign_id, product_id, price_id),
  INDEX idx_aff_product_rates (workspace_id, project_id, campaign_id)
);
CREATE TABLE IF NOT EXISTS crm_aff_product_overrides (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id BIGINT NOT NULL,
  affiliate_id BIGINT NOT NULL,
  product_id BIGINT NULL,
  price_id BIGINT NULL,
  rate_kind VARCHAR(8) NOT NULL DEFAULT 'percent',
  percent_bp INT NULL,
  flat_cents BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_aff_product_override (workspace_id, campaign_id, affiliate_id, product_id, price_id),
  INDEX idx_aff_product_overrides (workspace_id, project_id, campaign_id, affiliate_id)
);
ALTER TABLE crm_aff_referrals ADD COLUMN IF NOT EXISTS stopped_at DATETIME(3) NULL;
CREATE TABLE IF NOT EXISTS crm_aff_campaign_media (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id BIGINT NOT NULL,
  title VARCHAR(200) NOT NULL DEFAULT '',
  url VARCHAR(1000) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_aff_campaign_media (workspace_id, project_id, campaign_id)
);
ALTER TABLE crm_aff_settings ADD COLUMN IF NOT EXISTS require_tax_form TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_aff_commissions ADD COLUMN IF NOT EXISTS tier_of BIGINT NULL;
