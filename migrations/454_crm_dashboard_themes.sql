-- resumable
-- GHL parity lane D (D-A1-080): themes a project makes for its dashboards and widgets, next to the six fixed ones. A theme is
-- two colours: the accent (the top border of a widget) and a light background. Picked in a widget or dashboard theme setting as
-- c<id>. Used only with CRM_DASH_CUSTOM_THEMES=1. Additive: nothing existing changes.
--   accent, soft   #rrggbb, checked on save (soft must keep dark text readable)
CREATE TABLE IF NOT EXISTS crm_dashboard_themes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(40) NOT NULL,
  accent CHAR(7) NOT NULL,
  soft CHAR(7) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_dash_theme_name (workspace_id, project_id, name),
  INDEX idx_crm_dash_themes (workspace_id, project_id)
);
