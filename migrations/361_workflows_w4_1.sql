-- resumable
-- GoHighLevel parity W4.1 (workflow triggers, filters and actions). Additive and replay-safe: new columns with defaults and new tables;
-- no existing row is rewritten. One ADD COLUMN per statement (the runner skips a column or key that already exists). No CHARACTER SET /
-- COLLATE. MySQL 8 and MariaDB 10.11.
--   crm_workflow_schedules.fired_count   how many times a Scheduler workflow has fired, for its "stop after N runs" limit (D-A3-046)
--   crm_trigger_links.link_kind          'link' (a normal trigger link) or 'unsubscribe' (clicking it switches a channel off, D-A3-047)
--   crm_trigger_links.unsub_channel      for an unsubscribe link: sms, email, whatsapp, gmb, facebook or all
--   mem_settings.welcome_email           1 = a new member is sent the welcome email below (D-A3-071); 0 = off
--   mem_settings.welcome_subject / welcome_body   the editable template; {{name}} {{portal_name}} {{login_link}} {{expires}}
--   crm_shopify_stores                   a connected Shopify store: its webhook token and the sealed signing secret (GHL-496)
--   crm_shopify_seen                     webhook ids already handled, so a replayed delivery is refused

ALTER TABLE crm_workflow_schedules ADD COLUMN fired_count INT NOT NULL DEFAULT 0;

ALTER TABLE crm_trigger_links ADD COLUMN link_kind VARCHAR(12) NOT NULL DEFAULT 'link';
ALTER TABLE crm_trigger_links ADD COLUMN unsub_channel VARCHAR(8) NOT NULL DEFAULT '';

ALTER TABLE mem_settings ADD COLUMN welcome_email TINYINT NOT NULL DEFAULT 0;
ALTER TABLE mem_settings ADD COLUMN welcome_subject VARCHAR(160) NULL;
ALTER TABLE mem_settings ADD COLUMN welcome_body TEXT NULL;

CREATE TABLE IF NOT EXISTS crm_shopify_stores (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token CHAR(32) NOT NULL,
  shop_domain VARCHAR(120) NOT NULL,
  secret_sealed TEXT NOT NULL,
  active TINYINT NOT NULL DEFAULT 1,
  create_contacts TINYINT NOT NULL DEFAULT 1,
  received_count INT NOT NULL DEFAULT 0,
  last_received_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_shopify_token (token),
  UNIQUE KEY uq_crm_shopify_shop (project_id, shop_domain),
  INDEX idx_crm_shopify_ws (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_shopify_seen (
  store_id BIGINT NOT NULL,
  webhook_id VARCHAR(80) NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (store_id, webhook_id),
  INDEX idx_crm_shopify_seen_at (seen_at)
);

-- crm_ext_visitors: the tracking script (src/crm/ext-tracking.js) gives each browser a random id with no personal data. When that browser
-- submits a form with an email or phone the id is tied to the contact, so later page views, video progress and named events from the
-- same browser can start workflows (GHL-447, GHL-451, GHL-456). An anonymous browser raises nothing.
CREATE TABLE IF NOT EXISTS crm_ext_visitors (
  project_id INT NOT NULL,
  vid CHAR(24) NOT NULL,
  workspace_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (project_id, vid),
  INDEX idx_crm_ext_visitors_contact (workspace_id, contact_id)
);
