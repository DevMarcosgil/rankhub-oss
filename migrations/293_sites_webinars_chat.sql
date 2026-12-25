-- resumable
-- Webinars for native sites, chat widget variants, and partial survey capture (GHL parity wave 2, lane 11).
--   site_webinars         live (dated sessions) or evergreen (a video that starts for each person at the next slot). schedule is JSON:
--                         live      { sessions: ["2026-11-05T23:00:00Z", ...] }
--                         weekly    { weekday: 3, time: "18:00", tz: "America/New_York" }   (also used by live)
--                         evergreen { slots: ["09:00", "13:00", "19:00"], tz: "America/New_York" }
--   site_webinar_registrations  one row per person per session; the watch link carries a random token, stored hashed
--   site_webinar_watch    seconds watched, the furthest second reached; written by the player beacon (one row per registration)
--   crm_chat_widgets      mode (chat | email_sms | all_in_one), position, button label, extra settings JSON (booking address,
--                         phone, offline note). voice stays off: it needs a voice provider key
--   crm_forms.partial_capture  1 = a survey page sends the visitor's name and email as soon as they are typed, so an abandoned
--                         survey still leaves a contact (tagged partial-survey)
CREATE TABLE IF NOT EXISTS site_webinars (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NULL,
  title VARCHAR(160) NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'live',
  description VARCHAR(1000) NOT NULL DEFAULT '',
  video_url VARCHAR(500) NOT NULL DEFAULT '',
  replay_url VARCHAR(500) NOT NULL DEFAULT '',
  duration_min INT NOT NULL DEFAULT 60,
  schedule TEXT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  KEY ix_site_webinar (workspace_id, project_id, archived_at)
);

CREATE TABLE IF NOT EXISTS site_webinar_registrations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  webinar_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  session_at DATETIME(3) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_webinar_reg (webinar_id, contact_id, session_at),
  UNIQUE KEY uq_site_webinar_token (token_hash),
  KEY ix_site_webinar_reg (workspace_id, project_id, webinar_id)
);

CREATE TABLE IF NOT EXISTS site_webinar_watch (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  webinar_id BIGINT NOT NULL,
  registration_id BIGINT NOT NULL,
  seconds INT NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_webinar_watch (registration_id),
  KEY ix_site_webinar_watch (workspace_id, project_id, webinar_id)
);

ALTER TABLE crm_chat_widgets ADD COLUMN mode VARCHAR(12) NOT NULL DEFAULT 'chat';
ALTER TABLE crm_chat_widgets ADD COLUMN position VARCHAR(6) NOT NULL DEFAULT 'right';
ALTER TABLE crm_chat_widgets ADD COLUMN label VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE crm_chat_widgets ADD COLUMN extra TEXT NULL;
ALTER TABLE crm_forms ADD COLUMN partial_capture TINYINT NOT NULL DEFAULT 0;
