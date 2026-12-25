-- resumable
-- GHL parity wave 2, lane 14 (2026-10-19), Voice AI. Telephony is an adapter (src/ai/voice.js); lane 16 builds the Twilio one.
-- Until an adapter is registered and keyed, agents stay in needs_telephony and nothing dials or answers.
--   crm_ai_voice_agents  a phone agent: greeting, instructions, whether it reads the knowledge base, speech mode (pipeline or
--                        speech_to_speech), a hand-off number, booking, whether outbound calling is allowed, the post-call actions
--                        (summary note, follow-up task, tag), and an optional webhook endpoint for custom actions.
--                        status: draft, tested (a text test passed), deployed, needs_telephony.
--   crm_ai_calls         one row per call the adapter reports: direction, numbers, provider id (unique per provider), times, recording
--                        link, transcript, summary, outcome. post_call_done marks that the post-call actions ran once.
CREATE TABLE IF NOT EXISTS crm_ai_voice_agents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  greeting VARCHAR(300) NOT NULL DEFAULT '',
  instructions TEXT NOT NULL,
  use_kb TINYINT NOT NULL DEFAULT 1,
  voice VARCHAR(40) NOT NULL DEFAULT '',
  speech_mode VARCHAR(16) NOT NULL DEFAULT 'pipeline',
  transfer_number VARCHAR(20) NOT NULL DEFAULT '',
  transfer_when VARCHAR(300) NOT NULL DEFAULT '',
  booking TINYINT NOT NULL DEFAULT 0,
  calendar_id BIGINT NULL,
  outbound_enabled TINYINT NOT NULL DEFAULT 0,
  post_summary TINYINT NOT NULL DEFAULT 1,
  post_task TINYINT NOT NULL DEFAULT 0,
  post_tag VARCHAR(50) NOT NULL DEFAULT '',
  endpoint_id BIGINT NULL,
  number VARCHAR(20) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  tested_at DATETIME(3) NULL,
  deployed_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  INDEX idx_crm_ai_voice_agents (workspace_id, project_id, status)
);
CREATE TABLE IF NOT EXISTS crm_ai_calls (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  agent_id BIGINT NULL,
  contact_id BIGINT NULL,
  direction VARCHAR(3) NOT NULL DEFAULT 'in',
  from_number VARCHAR(24) NOT NULL DEFAULT '',
  to_number VARCHAR(24) NOT NULL DEFAULT '',
  provider VARCHAR(16) NOT NULL DEFAULT '',
  provider_call_id VARCHAR(80) NOT NULL DEFAULT '',
  status VARCHAR(12) NOT NULL DEFAULT 'completed',
  started_at DATETIME(3) NULL,
  duration_s INT NOT NULL DEFAULT 0,
  recording_url VARCHAR(1000) NOT NULL DEFAULT '',
  transcript MEDIUMTEXT NULL,
  summary TEXT NULL,
  outcome VARCHAR(40) NOT NULL DEFAULT '',
  post_call_done TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ai_call (workspace_id, provider, provider_call_id),
  INDEX idx_crm_ai_calls (workspace_id, project_id, id)
);
