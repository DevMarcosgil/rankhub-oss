-- resumable
-- GoHighLevel parity W9.1 (D-A2-016): inbound calls routed by working hours. Additive: one new table, no existing table changed.
--   crm_call_hours  at most one row per tracking number: its working hours, holiday dates and what a caller gets after hours.
--     Off until the owner switches it on (CRM_CALL_HOURS and the row's enabled flag). Written only by the owner or admin
--     (src/crm/phone/call-hours-db.js). No row means the number routes exactly as before.
CREATE TABLE IF NOT EXISTS crm_call_hours (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  number_id BIGINT NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 0,
  tz VARCHAR(64) NOT NULL DEFAULT 'America/New_York',
  open_time CHAR(5) NOT NULL DEFAULT '09:00',
  close_time CHAR(5) NOT NULL DEFAULT '17:00',
  days VARCHAR(20) NOT NULL DEFAULT '1,2,3,4,5',
  holidays VARCHAR(1000) NOT NULL DEFAULT '',
  after_action VARCHAR(16) NOT NULL DEFAULT 'voicemail',
  after_message VARCHAR(300) NOT NULL DEFAULT '',
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, number_id)
);
