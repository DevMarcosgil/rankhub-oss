-- 531 (GHL parity Wave 3, Batch C — Communities W8.2 purchase + community rows, 2026-11-30): the storage the Batch C rows need.
-- Everything additive + idempotent; no existing column is changed and no row is rewritten. Every new feature reads
-- these only behind its own default-off CRM_* flag, so applying this migration alone changes no behaviour.
--   mem_purchase_grants                        GHL-204 (one row per offer granted because an order was paid; the unique
--                                              key on project + order + offer makes a replayed payment grant nothing twice).
--   mem_offers.checkout_token / auto_course    D-A4-104 (one shareable checkout link per offer), D-A4-105 (an offer the
--                                              course form keeps for one course stays hidden from the offer list).
--   mem_settings.result_admin_email            GHL-208 (the optional second address quiz and assignment results go to).
--   mem_unlock_rules.kind / days               GHL-224 (unlock by level as today, by joining at all, N days after
--                                              joining, or by buying the offer in the group).
--   mem_cert_templates.valid_days              D-A4-109 (how many days a credential from this design stays valid).
--   mem_credentials.expires_at / expiry_reminded_at
--                                              D-A4-109 (the day this credential stops being valid; the day its one
--                                              expiry reminder was queued, so the daily sweep writes it once).
--   mem_lessons.comments_mode                  D-A4-113 (comments under a lesson: on, off, or locked to new comments).
--   mem_lesson_comments                        D-A4-113 (one comment on one lesson by one member; staff hide/restore/remove).
--   mem_settings.player_theme / player_progress / player_outline / player_instructor
--                                              D-A4-115 (the course player theme and its three section switches).
--   mem_groups.theme / custom_css / tab_labels / pinned
--                                              D-A4-124 (a group's own theme, sanitised custom CSS, renamed tab labels
--                                              as JSON, and a pinned flag that sorts the group first).
--   mem_post_tags                              D-A4-129 (the @member / #channel / #course tags parsed out of a post or
--                                              comment, so the words render as links and the notice is written once).
--   mem_post_previews                          D-A4-130 (the rich preview of the first link in a post or comment:
--                                              a video card from the address itself, or the fetched page card).
--   mem_groups.owner_member_id / profile_required, mem_members.bio
--                                              D-A4-136 (the group's owner member, who moderates; a group that asks
--                                              each member for a short profile first; the profile text itself).
CREATE TABLE IF NOT EXISTS mem_purchase_grants (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  order_id BIGINT NOT NULL,
  offer_id BIGINT NOT NULL,
  member_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_purchase_grants (project_id, order_id, offer_id),
  INDEX idx_mem_purchase_grants (workspace_id, project_id, member_id)
);
ALTER TABLE mem_offers ADD COLUMN IF NOT EXISTS checkout_token CHAR(32) NULL;
ALTER TABLE mem_offers ADD COLUMN IF NOT EXISTS auto_course TINYINT NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS uq_mem_offers_checkout_token ON mem_offers (checkout_token);
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS result_admin_email VARCHAR(254) NULL;
ALTER TABLE mem_unlock_rules ADD COLUMN IF NOT EXISTS kind VARCHAR(8) NOT NULL DEFAULT 'level';
ALTER TABLE mem_unlock_rules ADD COLUMN IF NOT EXISTS days INT NULL;
ALTER TABLE mem_cert_templates ADD COLUMN IF NOT EXISTS valid_days INT NULL;
ALTER TABLE mem_credentials ADD COLUMN IF NOT EXISTS expires_at DATETIME(3) NULL;
ALTER TABLE mem_credentials ADD COLUMN IF NOT EXISTS expiry_reminded_at DATETIME(3) NULL;
ALTER TABLE mem_lessons ADD COLUMN IF NOT EXISTS comments_mode VARCHAR(8) NOT NULL DEFAULT 'on';
CREATE TABLE IF NOT EXISTS mem_lesson_comments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  lesson_id BIGINT NOT NULL,
  member_id BIGINT NOT NULL,
  body VARCHAR(3000) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'visible',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_lesson_comments (workspace_id, project_id, lesson_id, status, id)
);
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS player_theme VARCHAR(20) NULL;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS player_progress TINYINT NOT NULL DEFAULT 1;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS player_outline TINYINT NOT NULL DEFAULT 1;
ALTER TABLE mem_settings ADD COLUMN IF NOT EXISTS player_instructor TINYINT NOT NULL DEFAULT 1;
ALTER TABLE mem_groups ADD COLUMN IF NOT EXISTS theme VARCHAR(20) NULL;
ALTER TABLE mem_groups ADD COLUMN IF NOT EXISTS custom_css TEXT NULL;
ALTER TABLE mem_groups ADD COLUMN IF NOT EXISTS tab_labels TEXT NULL;
ALTER TABLE mem_groups ADD COLUMN IF NOT EXISTS pinned TINYINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS mem_post_tags (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  target_kind VARCHAR(8) NOT NULL,
  target_id BIGINT NOT NULL,
  tag_kind VARCHAR(8) NOT NULL,
  ref_id BIGINT NOT NULL,
  member_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_post_tags (project_id, target_kind, target_id, tag_kind, ref_id),
  INDEX idx_mem_post_tags (workspace_id, project_id, target_kind, target_id)
);
CREATE TABLE IF NOT EXISTS mem_post_previews (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  target_kind VARCHAR(8) NOT NULL,
  target_id BIGINT NOT NULL,
  url VARCHAR(1000) NOT NULL,
  kind VARCHAR(8) NOT NULL DEFAULT 'page',
  provider VARCHAR(20) NULL,
  external_id VARCHAR(80) NULL,
  title VARCHAR(300) NULL,
  description VARCHAR(600) NULL,
  image_url VARCHAR(1000) NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'pending',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_post_previews (project_id, target_kind, target_id),
  INDEX idx_mem_post_previews (workspace_id, project_id, status)
);
ALTER TABLE mem_groups ADD COLUMN IF NOT EXISTS owner_member_id BIGINT NULL;
ALTER TABLE mem_groups ADD COLUMN IF NOT EXISTS profile_required TINYINT NOT NULL DEFAULT 0;
ALTER TABLE mem_members ADD COLUMN IF NOT EXISTS bio VARCHAR(600) NULL;
