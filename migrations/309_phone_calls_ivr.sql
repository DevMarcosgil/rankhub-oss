-- resumable
-- GHL parity lane 16, calls and IVR. Additive; CREATE TABLE IF NOT EXISTS only. No ENGINE/CHARSET/COLLATE.
--   crm_call_sessions  one row per provider call: direction, status, the other party, duration, and the recording METADATA
--                      (sid, provider URL without credentials, length). RankHub stores no audio bytes. is_voicemail marks a
--                      voicemail left by the caller. ivr_path is the digits the caller pressed, for example 1>2.
--   crm_ivr_menus      a phone menu stored as a JSON tree (validated in code, src/crm/phone/ivr.js) and rendered to TwiML.
CREATE TABLE IF NOT EXISTS crm_call_sessions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  number_id BIGINT NULL,
  contact_id BIGINT NULL,
  direction VARCHAR(8) NOT NULL,
  provider_call_sid VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ringing',
  peer VARCHAR(24) NOT NULL DEFAULT '',
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  answered_at DATETIME(3) NULL,
  ended_at DATETIME(3) NULL,
  duration_sec INT NOT NULL DEFAULT 0,
  recording_sid VARCHAR(64) NULL,
  recording_url VARCHAR(300) NOT NULL DEFAULT '',
  recording_sec INT NOT NULL DEFAULT 0,
  is_voicemail TINYINT NOT NULL DEFAULT 0,
  ivr_id BIGINT NULL,
  ivr_path VARCHAR(120) NOT NULL DEFAULT '',
  disposition_id BIGINT NULL,
  call_log_id BIGINT NULL,
  message_id BIGINT NULL,
  textback_sent TINYINT NOT NULL DEFAULT 0,
  requested_by INT NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  UNIQUE KEY uq_crm_call_sid (workspace_id, provider_call_sid),
  INDEX idx_crm_call_sessions (workspace_id, project_id, started_at),
  INDEX idx_crm_call_contact (workspace_id, project_id, contact_id)
);

CREATE TABLE IF NOT EXISTS crm_ivr_menus (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  tree MEDIUMTEXT NOT NULL,
  active TINYINT NOT NULL DEFAULT 1,
  version INT NOT NULL DEFAULT 1,
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ivr_name (workspace_id, project_id, name)
);
