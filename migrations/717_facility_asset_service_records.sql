-- 717: Building Components (owner order Dec 9, 2026): per-system lifespan + service records.
-- (a) field_facility_assets gains lifespan_years: the owner's own expected service life for the
--     component, in years. NULL = not set; the app never invents a lifespan — age is computed from
--     installed_on and remaining life shows only when the owner has set this.
-- (b) field_asset_service_records: the per-component maintenance log — one row per service event
--     (service / repair / inspection / replacement) with cost in integer cents and an optional
--     next-due date. Scoped by workspace_id + project_id like every facility table.
ALTER TABLE field_facility_assets ADD COLUMN IF NOT EXISTS lifespan_years DECIMAL(5,1) NULL;
CREATE TABLE IF NOT EXISTS field_asset_service_records (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  asset_id BIGINT NOT NULL,
  serviced_on DATE NOT NULL,
  kind VARCHAR(30) NOT NULL DEFAULT 'service',
  summary VARCHAR(500) NOT NULL DEFAULT '',
  cost_cents BIGINT NULL,
  vendor VARCHAR(120) NOT NULL DEFAULT '',
  next_due_on DATE NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_asset_service (workspace_id, project_id, asset_id, serviced_on)
) ENGINE=InnoDB;
