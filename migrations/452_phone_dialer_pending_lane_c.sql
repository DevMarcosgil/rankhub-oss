-- resumable
-- GoHighLevel parity lane C (2026-11-13), round 1 fix. Additive only: two columns on the dialer queue, default NULL.
--   crm_dial_queue.outcome_sec  GHL-769: the call length the person typed with the outcome (seconds), kept until the call log it belongs to exists.
--   crm_dial_queue.session_id   GHL-769: the phone-system call this person placed that was still up (no log yet) when the outcome was saved;
--                               the end-of-call webhook writes the outcome, note and length on the log it creates (one log, one Call Details event).
-- Written only while CRM_DIALER_OUTCOMES is on. NULL = the old behaviour.
ALTER TABLE crm_dial_queue ADD COLUMN outcome_sec INT NULL;
ALTER TABLE crm_dial_queue ADD COLUMN session_id BIGINT NULL;
ALTER TABLE crm_dial_queue ADD INDEX idx_crm_dial_queue_session (workspace_id, project_id, session_id);
