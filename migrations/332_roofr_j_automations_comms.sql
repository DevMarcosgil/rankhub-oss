-- Roofr lane J (2026-10-30): automations + communications.
-- crm_status_watch: the last value the status scan saw per object, so a work order / material order / change order /
-- invoice status, a job owner, crew or tag set that moved raises one workflow event (src/crm/status-watch.js).
CREATE TABLE IF NOT EXISTS crm_status_watch (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL,
  object_id BIGINT NOT NULL,
  last_value VARCHAR(500) NOT NULL DEFAULT '',
  checked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (project_id, kind, object_id),
  INDEX idx_status_watch_ws (workspace_id)
);
-- A saved email template is Marketing (logo and brand styling) or Plain text (no logo, short and personal).
ALTER TABLE crm_email_templates ADD COLUMN content_style VARCHAR(10) NOT NULL DEFAULT 'marketing';
