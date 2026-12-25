-- resumable
-- GHL parity wave 2, lane 9: what the contact actions and triggers need. Additive, replay-safe, no CHARACTER SET / COLLATE.
--   crm_contacts.engagement_score   running score; every change is logged in crm_engagement_log
--   crm_engagement_rules            per project: points for a reply / click / open / form / booking (0 = does not count)
--   crm_contact_followers           team members who follow a contact
--   crm_booking_links               single-use calendar links made by the workflow action
--   crm_notes.edited_at             when a note was last edited (the Note Changed trigger)
ALTER TABLE crm_contacts ADD COLUMN engagement_score INT NOT NULL DEFAULT 0;
ALTER TABLE crm_notes ADD COLUMN edited_at DATETIME(3) NULL;

CREATE TABLE IF NOT EXISTS crm_engagement_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  delta INT NOT NULL,
  score_after INT NOT NULL,
  reason VARCHAR(80) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_engagement_log (workspace_id, contact_id, id)
);

CREATE TABLE IF NOT EXISTS crm_engagement_rules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  w_reply INT NOT NULL DEFAULT 0,
  w_click INT NOT NULL DEFAULT 0,
  w_open INT NOT NULL DEFAULT 0,
  w_form INT NOT NULL DEFAULT 0,
  w_booking INT NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_engagement_rules (project_id)
);

CREATE TABLE IF NOT EXISTS crm_contact_followers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_contact_follower (contact_id, user_id),
  INDEX idx_crm_contact_follower (workspace_id, project_id, user_id)
);

CREATE TABLE IF NOT EXISTS crm_booking_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  token CHAR(32) NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_booking_link (token),
  INDEX idx_crm_booking_link (workspace_id, project_id, calendar_id)
);
