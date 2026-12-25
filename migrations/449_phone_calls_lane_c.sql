-- resumable
-- GoHighLevel parity lane C (2026-11-13), calls. Additive only: new columns and two new tables, nothing existing is rewritten.
--   crm_dial_queue.outcome_id / outcome_note / call_log_id   GHL-769: the call outcome picked when a queue item is finished, and the
--                                                            call log row it was written to (CRM_DIALER_OUTCOMES).
--   crm_dial_queue.manual_action_id                          GHL-769: the workflow Manual action (kind call) a queue item came from.
--   crm_spam_safe_numbers                                    D-A2-018: callers that are never rejected as spam (CRM_SPAM_SAFE_LIST).
--   crm_spam_settings                                        D-A2-018: the owner's repeat-caller rule; blank = no rule.
-- Rows are written only while the matching flag is on. No row (or a NULL column) means the old behaviour.
ALTER TABLE crm_dial_queue ADD COLUMN outcome_id BIGINT NULL;
ALTER TABLE crm_dial_queue ADD COLUMN outcome_note VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE crm_dial_queue ADD COLUMN call_log_id BIGINT NULL;
ALTER TABLE crm_dial_queue ADD COLUMN manual_action_id BIGINT NULL;
ALTER TABLE crm_dial_queue ADD INDEX idx_crm_dial_queue_action (workspace_id, project_id, manual_action_id);
CREATE TABLE IF NOT EXISTS crm_spam_safe_numbers (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  e164 VARCHAR(20) NOT NULL,
  added_by INT NULL,
  added_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, e164)
);
CREATE TABLE IF NOT EXISTS crm_spam_settings (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  repeat_max_calls INT NULL,
  repeat_window_minutes INT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id)
);
