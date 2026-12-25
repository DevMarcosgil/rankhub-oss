-- resumable
-- GoHighLevel parity lane C (2026-11-13), texting quality and the daily limit. Additive only: two new tables.
--   crm_sms_quality       D-A2-011 / D-A2-053: one row per project. The owner's warn and pause levels for the failed-text rate and the
--                         STOP rate (blank = that check is off; nothing has a built-in level), the window they are counted over, the
--                         fewest texts before a level applies, and an owner-typed ramp for a new sender (daily limits, one per day).
--                         Used only when CRM_SMS_QUALITY or CRM_SMS_RAMP is on; no row = no check.
--   crm_sms_cap_requests  D-A2-053: a member asks the owner to raise the daily text limit; the owner approves or declines.
CREATE TABLE IF NOT EXISTS crm_sms_quality (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  window_days INT NOT NULL DEFAULT 7,
  min_attempts INT NULL,
  warn_failed_pct DECIMAL(5,2) NULL,
  pause_failed_pct DECIMAL(5,2) NULL,
  warn_optout_pct DECIMAL(5,2) NULL,
  pause_optout_pct DECIMAL(5,2) NULL,
  ramp_stages VARCHAR(400) NOT NULL DEFAULT '',
  ramp_started_on DATE NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS crm_sms_cap_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  requested_by INT NULL,
  requested_cap INT NOT NULL,
  reason VARCHAR(300) NOT NULL DEFAULT '',
  status VARCHAR(10) NOT NULL DEFAULT 'open',
  decided_by INT NULL,
  decided_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_sms_cap_requests (workspace_id, project_id, status)
);
