-- resumable
-- CRM dashboard layouts (GHL parity lane 8, 2026-10-19). One row per (workspace, project, user): which dashboard widgets
-- that login shows, in what order, and the date range and pipeline they saved. Additive and replay-safe: CREATE TABLE IF
-- NOT EXISTS only, no data statements. No CHARACTER SET / COLLATE here (test/schema.collation.test.js).
--   widgets      JSON array of widget keys in display order (src/crm/dashboard-widgets.js WIDGETS); unknown keys are dropped on read
--   range_key    saved date range (1m|6m|1y|2y|all), empty = the page default
--   pipeline_id  saved pipeline filter, NULL = all pipelines (plain column: nullable columns stay out of the UNIQUE key)
CREATE TABLE IF NOT EXISTS crm_dashboard_layouts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  widgets TEXT NOT NULL,
  range_key VARCHAR(8) NOT NULL DEFAULT '',
  pipeline_id BIGINT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_dash_layout (workspace_id, project_id, user_id)
);
