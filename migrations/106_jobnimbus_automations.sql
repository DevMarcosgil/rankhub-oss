-- resumable
-- JobNimbus batch 4 (2026-10-04, MARCO66): automations. Time-based triggers, job-aware conditions and actions,
-- outbound and inbound webhooks, gated document emails, the recipe library and API skip/actor flags. One ADD COLUMN /
-- ADD INDEX per statement so the runner can replay this file (an existing column or index is skipped).
--
-- crm_time_trigger_marks   one row per (project, trigger, object, Eastern day): the scheduled job crm_time_triggers
--                          emits invoice_overdue / task_due / job_stale_status at most once per object per day.
-- crm_webhook_endpoints    outbound webhook targets per project: url, a 64-hex signing secret (HMAC-SHA256 of the
--                          body, header X-RankHub-Signature: sha256=<hex>), active.
-- crm_webhook_deliveries   one row per attempt: delivery_key (run + step seq), attempt 1..4, HTTP status, ms, error.
-- crm_inbound_hooks        public POST /hooks/in/<token> (32 hex): optional workflow scope, create_contact (match by
--                          email/phone only unless set), active, received counters.
-- crm_workspace_settings   batch 105 creates this table as one row per workspace with typed columns; this file creates
--                          the same shape when 105 has not run yet (105's CREATE then skips and the columns are already
--                          here), and adds outbound_email (0 = off, the default: nothing is emailed).
-- crm_workflow_events      actor: who caused the event (user:<id>, key:<api key id>, hook:<id>, system).
CREATE TABLE IF NOT EXISTS crm_time_trigger_marks (
  project_id INT NOT NULL,
  trigger_type VARCHAR(48) NOT NULL,
  object_key VARCHAR(80) NOT NULL,
  day DATE NOT NULL,
  workspace_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (project_id, trigger_type, object_key, day),
  INDEX idx_crm_tt_marks_day (day)
);
CREATE TABLE IF NOT EXISTS crm_webhook_endpoints (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL DEFAULT '',
  url VARCHAR(500) NOT NULL,
  secret CHAR(64) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_crm_wh_endpoints (workspace_id, project_id, active)
);
CREATE TABLE IF NOT EXISTS crm_webhook_deliveries (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  endpoint_id BIGINT NOT NULL,
  delivery_key VARCHAR(80) NOT NULL,
  run_id BIGINT NULL,
  event VARCHAR(48) NOT NULL DEFAULT '',
  attempt INT NOT NULL DEFAULT 1,
  status VARCHAR(10) NOT NULL,
  status_code INT NULL,
  ms INT NULL,
  error VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wh_delivery (delivery_key, attempt),
  INDEX idx_crm_wh_deliveries (workspace_id, project_id, endpoint_id, id)
);
CREATE TABLE IF NOT EXISTS crm_inbound_hooks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  token CHAR(32) NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL DEFAULT '',
  workflow_id BIGINT NULL,
  create_contact TINYINT(1) NOT NULL DEFAULT 0,
  active TINYINT(1) NOT NULL DEFAULT 1,
  received_count INT NOT NULL DEFAULT 0,
  last_received_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_inbound_token (token),
  INDEX idx_crm_inbound_hooks (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS crm_workspace_settings (
  workspace_id INT NOT NULL PRIMARY KEY,
  display_name_format VARCHAR(16) NOT NULL DEFAULT 'first_last',
  cal_hours_start TINYINT NOT NULL DEFAULT 7,
  cal_hours_end TINYINT NOT NULL DEFAULT 19,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);
ALTER TABLE crm_workspace_settings ADD COLUMN outbound_email TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE crm_workflow_events ADD COLUMN actor VARCHAR(40) NULL;
