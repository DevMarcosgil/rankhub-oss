-- resumable
-- Estimating catalog prices (2026-11-11, slice A of
-- docs/superpowers/specs/2026-11-11-rankhub-estimating-item-database-design.md).
-- Additive. The purchase cost (cost_cents) is not changed. Every new money and hours
-- column is NULL until someone types a number. Empty is not zero.
-- field_catalog holds the item and its own price (one action and grade).
-- field_catalog_prices holds other actions and grades of that same item. Those rows
-- are not copies of the item.
ALTER TABLE field_catalog ADD COLUMN item_code VARCHAR(60) NULL;
ALTER TABLE field_catalog ADD COLUMN long_description TEXT NULL;
ALTER TABLE field_catalog ADD COLUMN estimate_unit VARCHAR(12) NULL;
ALTER TABLE field_catalog ADD COLUMN default_action VARCHAR(20) NULL;
ALTER TABLE field_catalog ADD COLUMN grade VARCHAR(12) NULL;
ALTER TABLE field_catalog ADD COLUMN unit_materials_cents INT NULL;
ALTER TABLE field_catalog ADD COLUMN unit_labor_cents INT NULL;
ALTER TABLE field_catalog ADD COLUMN unit_equipment_cents INT NULL;
ALTER TABLE field_catalog ADD COLUMN unit_market_cents INT NULL;
ALTER TABLE field_catalog ADD COLUMN labor_hours_per_unit DECIMAL(12,4) NULL;
ALTER TABLE field_catalog ADD COLUMN trade VARCHAR(60) NULL;
ALTER TABLE field_catalog ADD COLUMN quantity_source VARCHAR(40) NULL;
ALTER TABLE field_catalog ADD COLUMN include_subtractions TINYINT NULL;
ALTER TABLE field_catalog ADD COLUMN apply_op TINYINT NULL;
ALTER TABLE field_catalog ADD COLUMN min_charge_group VARCHAR(60) NULL;
ALTER TABLE field_catalog ADD COLUMN min_charge_cents INT NULL;
ALTER TABLE field_catalog ADD COLUMN debris_volume DECIMAL(12,4) NULL;
ALTER TABLE field_catalog ADD COLUMN price_list_name VARCHAR(120) NULL;
ALTER TABLE field_catalog ADD COLUMN effective_month CHAR(7) NULL;
ALTER TABLE field_catalog ADD COLUMN price_source_note VARCHAR(255) NULL;
CREATE TABLE IF NOT EXISTS field_catalog_prices (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  catalog_id BIGINT NOT NULL,
  action VARCHAR(20) NOT NULL DEFAULT '',
  grade VARCHAR(12) NOT NULL DEFAULT '',
  estimate_unit VARCHAR(12) NULL,
  unit_materials_cents INT NULL,
  unit_labor_cents INT NULL,
  unit_equipment_cents INT NULL,
  unit_market_cents INT NULL,
  labor_hours_per_unit DECIMAL(12,4) NULL,
  trade VARCHAR(60) NULL,
  quantity_source VARCHAR(40) NULL,
  include_subtractions TINYINT NULL,
  apply_op TINYINT NULL,
  min_charge_group VARCHAR(60) NULL,
  min_charge_cents INT NULL,
  debris_volume DECIMAL(12,4) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_catalog_prices_pair (catalog_id, action, grade),
  INDEX idx_field_catalog_prices_scope (workspace_id, project_id, catalog_id)
);
