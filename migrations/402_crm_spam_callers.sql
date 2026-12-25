-- GHL-D-A6-110 (W10.5): callers marked as spam from the phone call log. Additive: one new table, nothing existing is touched.
--   crm_spam_numbers   one row per workspace, project and caller number (E.164). A marked number's next inbound call is
--                      rejected only when CRM_SPAM_CALLERS=1 (config.crm.spamCallers); the rows stay either way.
CREATE TABLE IF NOT EXISTS crm_spam_numbers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  e164 VARCHAR(20) NOT NULL,
  marked_by INT NULL,
  marked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_spam_numbers (workspace_id, project_id, e164)
);
