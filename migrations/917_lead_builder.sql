-- 917_lead_builder.sql (Lead Builder, 2026-12-22)
-- The Grow Lead Builder (LEAD_BUILDER=1): plain-English campaign briefs
-- become structured specs with a hard dollar cost cap; runs fetch local
-- businesses through provider adapters (catalog in src/lead-builder/
-- engine.js), segment them signal × role, dedupe in-run and against the
-- CRM, and account every record in a per-run cost ledger that hard-stops
-- at the cap. Money here is integer MICRO-dollars (the per-record data
-- costs are sub-cent; Treg's X-Treg-Cost-Micro unit), never float.
-- Records are born outreach_ready=0: a list becomes outreach only after
-- the DNC/consent scrub, which lives on a different surface.
-- Additive only; every row is workspace_id + project_id scoped.

CREATE TABLE IF NOT EXISTS lead_campaigns (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  brief TEXT NULL,
  spec JSON NOT NULL,
  cap_micro BIGINT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_lead_campaigns_scope (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS lead_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  campaign_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'running',
  quoted_micro BIGINT NOT NULL DEFAULT 0,
  spent_micro BIGINT NOT NULL DEFAULT 0,
  fetched INT NOT NULL DEFAULT 0,
  kept INT NOT NULL DEFAULT 0,
  dupes_in_run INT NOT NULL DEFAULT 0,
  dupes_crm INT NOT NULL DEFAULT 0,
  stopped_reason VARCHAR(24) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at DATETIME(3) NULL,
  INDEX idx_lead_runs_campaign (campaign_id, id),
  INDEX idx_lead_runs_scope (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS lead_records (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  run_id BIGINT NOT NULL,
  campaign_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(200) NOT NULL,
  phone VARCHAR(40) NOT NULL DEFAULT '',
  website VARCHAR(255) NOT NULL DEFAULT '',
  address VARCHAR(300) NOT NULL DEFAULT '',
  rating DECIMAL(2,1) NULL,
  reviews INT NULL,
  segment_key VARCHAR(80) NOT NULL DEFAULT '',
  tags JSON NULL,
  people JSON NULL,
  dedupe_key VARCHAR(220) NOT NULL DEFAULT '',
  dedupe_status VARCHAR(20) NOT NULL DEFAULT 'new',
  cost_micro BIGINT NOT NULL DEFAULT 0,
  outreach_ready TINYINT NOT NULL DEFAULT 0,
  crm_contact_id BIGINT NULL,
  crm_opportunity_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_lead_records_run (run_id, id),
  INDEX idx_lead_records_dedupe (workspace_id, project_id, dedupe_key)
);
