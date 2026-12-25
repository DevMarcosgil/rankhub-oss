-- 560 (GHL parity Batch R4 - W4.8 + W4.9, 2026-11-30): PROVISIONAL NUMBER. dot's R3 has not posted its last migration yet
-- (#all-jarvis, 2026-11-30 21:20 EST: "Treat 560+ as tentative"); renumber this file if R3 lands on 560.
-- Additive + idempotent: one new table, nothing existing is changed. Read only behind CRM_APP_CONNECTORS (default off), so
-- applying this migration alone changes no behaviour. D-A3-108 (subscription price change) needs no storage: it writes the
-- existing crm_pay_subscriptions price / product / amount columns.
--   crm_app_connections   D-A3-072..089: one outside-app connection per project and app. `secret` holds the app's token
--                         sealed by src/vault.js (never returned; `mask` is the last 4 for the page). `hook_token` is the
--                         public /hooks/apps/<token> address that raises marketplace_app_trigger. `hook_secret` keeps the
--                         sealed handshake value an app sends (Asana X-Hook-Secret, Notion verification_token).
--                         `settings` is the app's non-secret settings JSON (Basecamp account id, Apps Script address).
--                         active=0 is a disconnected app; rows are never deleted by the feature.
CREATE TABLE IF NOT EXISTS crm_app_connections (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  app_key VARCHAR(32) NOT NULL,
  secret TEXT NOT NULL,
  mask VARCHAR(16) NOT NULL DEFAULT '',
  settings TEXT NULL,
  hook_token CHAR(32) NOT NULL,
  hook_secret TEXT NULL,
  create_contact TINYINT(1) NOT NULL DEFAULT 0,
  active TINYINT(1) NOT NULL DEFAULT 1,
  event_count INT NOT NULL DEFAULT 0,
  last_event_at DATETIME(3) NULL,
  sent_count INT NOT NULL DEFAULT 0,
  last_sent_at DATETIME(3) NULL,
  created_by BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_app_conn (workspace_id, project_id, app_key),
  UNIQUE KEY uq_crm_app_conn_hook (hook_token),
  INDEX idx_crm_app_conn (workspace_id, project_id, active)
);
