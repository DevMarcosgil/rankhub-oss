-- resumable
-- GoHighLevel parity W9.3 (GHL-748 phone pricing and billing, D-A2-074 communication spend). Additive: one new table.
--   crm_phone_rates  one row per (workspace, project): what the owner pays per SMS segment and per billable call minute.
--     Both start EMPTY (NULL). RankHub never invents a price: while a rate is empty, the usage view shows the units and
--     says "set your rate" instead of a cost. Typed by the owner or admin only (src/crm/phone/billing.js).
CREATE TABLE IF NOT EXISTS crm_phone_rates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  sms_segment_rate DECIMAL(10,4) NULL,
  voice_minute_rate DECIMAL(10,4) NULL,
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_phone_rates (workspace_id, project_id)
);
