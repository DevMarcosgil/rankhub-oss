-- resumable
-- GoHighLevel parity W7.1 (CRM dashboards and widgets). Additive and replay-safe: CREATE TABLE IF NOT EXISTS only, no data
-- statements, no CHARACTER SET / COLLATE (test/schema.collation.test.js). MySQL 8 and MariaDB 10.11.
--   crm_dashboards          additional named dashboards (GHL-019). widgets = JSON array of widget keys in display order. The
--                           per-user layout of migration 276 stays "My dashboard" and is not touched.
--   crm_dashboard_perms     who may open a named dashboard, by account role (GHL-020): level none|view|edit|full, can_export 0|1
--   crm_dashboard_elements  free elements: sticky note, title, text box, image, embed (F-129, D-A1-093, D-A1-094). Key el_<id>.
--                           owner_user_id is the creator for elements on "My dashboard" (dashboard_id 0), 0 on a named dashboard.
--   crm_dashboard_settings  per widget (widget_key = the layout key) and per dashboard (widget_key = '*') settings as JSON:
--                           filter group, chart type, theme, trend direction, size, timezone, quick filters (GHL-013, D-A1-078/080/096/097)
--                           dashboard_id 0 = "My dashboard"; owner_user_id = the login for dashboard 0, else 0.
CREATE TABLE IF NOT EXISTS crm_dashboards (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  widgets TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_dashboards_name (workspace_id, project_id, name),
  INDEX idx_crm_dashboards (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_dashboard_perms (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  dashboard_id BIGINT NOT NULL,
  role VARCHAR(12) NOT NULL,
  level VARCHAR(8) NOT NULL DEFAULT 'view',
  can_export TINYINT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_crm_dashboard_perm (dashboard_id, role),
  INDEX idx_crm_dashboard_perms (workspace_id, dashboard_id)
);

CREATE TABLE IF NOT EXISTS crm_dashboard_elements (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  dashboard_id BIGINT NOT NULL DEFAULT 0,
  owner_user_id INT NOT NULL DEFAULT 0,
  kind VARCHAR(8) NOT NULL,
  config TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_dashboard_elements (workspace_id, project_id, dashboard_id, owner_user_id)
);

CREATE TABLE IF NOT EXISTS crm_dashboard_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  dashboard_id BIGINT NOT NULL DEFAULT 0,
  owner_user_id INT NOT NULL DEFAULT 0,
  widget_key VARCHAR(24) NOT NULL,
  settings TEXT NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_dashboard_settings (workspace_id, project_id, dashboard_id, owner_user_id, widget_key)
);
