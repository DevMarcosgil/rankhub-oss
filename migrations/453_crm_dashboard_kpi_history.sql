-- resumable
-- GHL parity lane D (D-A1-078): the value a dashboard figure showed, one row per dashboard, widget, figure and day. An open-now
-- figure (open pipeline, open tasks, open deal age) and a custom metric have no "period before" to compute, so their trend badge
-- compares with the value the same dashboard recorded on an earlier day of the window, and says which day. A day keeps the last
-- value shown that day.
-- Written only with CRM_DASH_KPI_HISTORY=1, by a signed-in viewer, from an unfiltered view (no quick filter, no pipeline filter,
-- a login that sees every record and may see money). Additive: nothing existing changes.
--   dashboard_id    crm_dashboards.id, or 0 for "My dashboard"
--   owner_user_id   the login whose "My dashboard" it is; 0 for a named dashboard
--   value           the number shown (dollars for an amount, a percentage as its number)
CREATE TABLE IF NOT EXISTS crm_dashboard_kpi_history (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  dashboard_id BIGINT NOT NULL DEFAULT 0,
  owner_user_id INT NOT NULL DEFAULT 0,
  widget_key VARCHAR(40) NOT NULL,
  label VARCHAR(80) NOT NULL,
  day DATE NOT NULL,
  value DECIMAL(20,4) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_dash_kpi_day (workspace_id, project_id, dashboard_id, owner_user_id, widget_key, label, day),
  INDEX idx_crm_dash_kpi_lookup (workspace_id, project_id, dashboard_id, owner_user_id, day)
);
