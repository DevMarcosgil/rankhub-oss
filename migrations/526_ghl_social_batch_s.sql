-- 526 (GHL parity Wave 3, Batch S — social, 2026-11-30): the storage the Batch S rows need.
-- Everything additive + idempotent; no existing column is changed and no row is rewritten.
--   crm_review_widgets        GHL-345: several review widgets per project (the settings widget stays the default).
--   social_approval_links     D-A5-005: hashed-token + password approval pages for an outside reviewer.
--   social_account_groups     D-A5-007: named channel groups picked on Compose.
--   social_account_health     GHL-288: last disconnect state per channel (reason + time), read by the planner banner.
--   crm_testimonial_collectors / crm_testimonials (tables exist since 318) gain welcome/thanks text, an uploaded
--                             media file, the marketing-consent flag and the matched contact — D-A5-063/064.
--   crm_review_disputes       D-A5-061: a Google review report/dispute and its tracked status (filed by hand on
--                             Google's form; RankHub tracks it — there is no GBP API access).
--   launchpad_dismissals      GHL-006/GHL-010: per-user dismissal of launchpad nudges / the mobile app prompt.
--   social_queues.paused + .category, social_posts.category + .retry_count + .first_comment
--                             GHL-280 (queues), D-A5-026 (retry), D-A5-006 (first comment).
--   crm_review_settings.invite_goal_monthly + .request_image_url  GHL-355 (goal), D-A5-058 (photo in requests).
--   crm_review_requests.group_key   GHL-338: one key shared by the channels of one multi-channel ask.
--   crm_reviews.reply_posted_at     D-A5-062: when an approved Facebook reply was actually posted.
CREATE TABLE IF NOT EXISTS crm_review_widgets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL DEFAULT '',
  token CHAR(32) NOT NULL,
  layout VARCHAR(16) NOT NULL DEFAULT 'list',
  mode VARCHAR(8) NOT NULL DEFAULT 'light',
  colors JSON NULL,
  header_text VARCHAR(200) NOT NULL DEFAULT '',
  filters JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_review_widget_token (token),
  INDEX idx_crm_review_widgets (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS social_approval_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  password_hash VARCHAR(255) NOT NULL DEFAULT '',
  post_ids JSON NULL,
  expires_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_social_approval_token (token_hash),
  INDEX idx_social_approval (workspace_id, project_id, expires_at)
);
ALTER TABLE social_approval_links ADD COLUMN IF NOT EXISTS revoked_at DATETIME(3) NULL;

CREATE TABLE IF NOT EXISTS social_account_groups (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  channels VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_social_acct_groups (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS social_account_health (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  channel VARCHAR(16) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ok',
  reason VARCHAR(300) NOT NULL DEFAULT '',
  at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_social_acct_health (workspace_id, project_id, channel)
);

ALTER TABLE crm_testimonial_collectors ADD COLUMN IF NOT EXISTS welcome_text VARCHAR(1000) NOT NULL DEFAULT '';
ALTER TABLE crm_testimonial_collectors ADD COLUMN IF NOT EXISTS thanks_text VARCHAR(1000) NOT NULL DEFAULT '';
ALTER TABLE crm_testimonials ADD COLUMN IF NOT EXISTS media_id BIGINT NULL;
ALTER TABLE crm_testimonials ADD COLUMN IF NOT EXISTS consent TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_testimonials ADD COLUMN IF NOT EXISTS contact_id BIGINT NULL;

CREATE TABLE IF NOT EXISTS crm_review_disputes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  review_ref VARCHAR(191) NOT NULL DEFAULT '',
  source VARCHAR(16) NOT NULL DEFAULT 'google',
  reason VARCHAR(300) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'filed',
  filed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_crm_review_disputes (workspace_id, project_id, status)
);

CREATE TABLE IF NOT EXISTS social_notice_settings (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  on_failed TINYINT NOT NULL DEFAULT 1,
  on_approval TINYINT NOT NULL DEFAULT 1,
  on_expiring TINYINT NOT NULL DEFAULT 1,
  on_expired TINYINT NOT NULL DEFAULT 1,
  recipients VARCHAR(1000) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS social_media_settings (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  watermark_media_id BIGINT NULL,
  watermark_corner VARCHAR(12) NOT NULL DEFAULT 'se',
  watermark_pct SMALLINT NOT NULL DEFAULT 18,
  watermark_channels VARCHAR(255) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS launchpad_dismissals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  step_key VARCHAR(60) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_launchpad_dismiss (workspace_id, project_id, user_id, step_key)
);

ALTER TABLE social_queues ADD COLUMN IF NOT EXISTS paused TINYINT NOT NULL DEFAULT 0;
ALTER TABLE social_queues ADD COLUMN IF NOT EXISTS category VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS category VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS retry_count INT NOT NULL DEFAULT 0;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS first_comment TEXT NULL;
ALTER TABLE crm_review_settings ADD COLUMN IF NOT EXISTS invite_goal_monthly INT NOT NULL DEFAULT 0;
ALTER TABLE crm_review_settings ADD COLUMN IF NOT EXISTS request_image_url VARCHAR(1000) NOT NULL DEFAULT '';
ALTER TABLE crm_review_requests ADD COLUMN IF NOT EXISTS group_key VARCHAR(24) NOT NULL DEFAULT '';
ALTER TABLE crm_reviews ADD COLUMN IF NOT EXISTS reply_posted_at DATETIME(3) NULL;
