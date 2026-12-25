-- resumable
-- GHL parity wave 2, lane 14 (2026-10-19), Conversation AI: one bot per project, the threads it has handled, its suggestions.
--   crm_ai_bots         enabled is off by default. mode: suggest (a reply is saved as a DRAFT for a person) or auto (the draft is
--                       passed to the normal send path, which applies consent, the outbound email switch and the SMS gate). channels is
--                       a comma list of sms,email. followup_hours 0 = no follow-ups; max_followups caps them per thread.
--   crm_ai_threads      per conversation: the last inbound message the bot has handled (so one message is answered once), a pause flag
--                       (per-contact bot status; set by a person, by a hand-off word or by a staff reply), and counters.
--   crm_ai_suggestions  every draft the bot made: the inbound message it answers, the draft message row, what happened to it
--                       (pending, sent, blocked, held by the brand check, dismissed, failed). Unique per inbound message and kind.
CREATE TABLE IF NOT EXISTS crm_ai_bots (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 0,
  mode VARCHAR(8) NOT NULL DEFAULT 'suggest',
  channels VARCHAR(20) NOT NULL DEFAULT 'sms,email',
  persona VARCHAR(80) NOT NULL DEFAULT '',
  instructions TEXT NULL,
  use_kb TINYINT NOT NULL DEFAULT 1,
  booking TINYINT NOT NULL DEFAULT 0,
  calendar_id BIGINT NULL,
  followup_hours INT NOT NULL DEFAULT 0,
  max_followups TINYINT NOT NULL DEFAULT 2,
  max_auto_per_thread TINYINT NOT NULL DEFAULT 5,
  handoff_words VARCHAR(300) NOT NULL DEFAULT '',
  template_key VARCHAR(40) NOT NULL DEFAULT '',
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ai_bot (project_id),
  INDEX idx_crm_ai_bots (workspace_id, enabled)
);
CREATE TABLE IF NOT EXISTS crm_ai_threads (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  conversation_id BIGINT NOT NULL,
  last_inbound_id BIGINT NOT NULL DEFAULT 0,
  paused TINYINT NOT NULL DEFAULT 0,
  paused_reason VARCHAR(160) NOT NULL DEFAULT '',
  replies INT NOT NULL DEFAULT 0,
  followups INT NOT NULL DEFAULT 0,
  last_ai_at DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ai_thread (conversation_id),
  INDEX idx_crm_ai_threads (workspace_id, project_id, paused)
);
CREATE TABLE IF NOT EXISTS crm_ai_suggestions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  conversation_id BIGINT NOT NULL,
  inbound_message_id BIGINT NOT NULL,
  draft_message_id BIGINT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'reply',
  mode VARCHAR(8) NOT NULL DEFAULT 'suggest',
  body TEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  reason VARCHAR(200) NOT NULL DEFAULT '',
  sources VARCHAR(200) NOT NULL DEFAULT '',
  input_tokens INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ai_suggestion (conversation_id, inbound_message_id, kind),
  INDEX idx_crm_ai_suggestions (workspace_id, project_id, status, id)
);
