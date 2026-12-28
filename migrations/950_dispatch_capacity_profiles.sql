-- G-10 Capacity-aware dispatch & booking (2026-12-27): one dispatch profile per crew — the skills the
-- crew can do, where it starts the day (home base), and how many working minutes it can take in a day.
-- The scoring layer in src/field/dispatch-capacity.js reads these profiles plus the day's already
-- scheduled work orders; a crew with no profile keeps the defaults (480 minutes, no skills, no base),
-- so existing workspaces behave exactly as before until a profile is saved.
-- Additive and idempotent; MariaDB 10.11 compatible (no generated columns, no functional indexes).
CREATE TABLE IF NOT EXISTS field_dispatch_profiles (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  crew_id BIGINT NOT NULL,
  skills VARCHAR(500) NOT NULL DEFAULT '',
  home_label VARCHAR(160) NOT NULL DEFAULT '',
  home_lat DECIMAL(9,6) NULL,
  home_lng DECIMAL(9,6) NULL,
  daily_capacity_minutes INT NOT NULL DEFAULT 480,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_dispatch_profiles_crew (workspace_id, project_id, crew_id),
  INDEX idx_field_dispatch_profiles_scope (workspace_id, project_id, active)
);
