-- resumable
-- Trucks & Stock lane, Part A (2026-10-24): vehicles, stock held per location, par lists and transfers. Additive and idempotent:
-- CREATE TABLE IF NOT EXISTS, one ADD COLUMN per statement (the runner skips a column that already exists). MySQL 8 and MariaDB 10.11.
-- Quantities are milli-units (BIGINT, 3 decimals). The Books item total stays the sum of the location levels; Books remains the ledger.
--   field_vehicles              one row per truck; location_id is the truck's own stock location, workspace_location_id its Books Location.
--   field_stock_locations       where stock can sit: shop, vehicle (one per vehicle) or job.
--   field_stock_levels          on-hand per item per location; no row means "No count yet".
--   field_par_lists             what a truck should carry; vehicle_id NULL is a template usable by any truck.
--   field_par_list_items        one target quantity per item on a par list, grouped under a heading.
--   field_stock_transfers       restock, to_job, return, count and shrink events; material_order_id links a delivery receipt.
--   field_stock_transfer_lines  the items moved by a transfer; books_move_id is 0 when the line was stock-neutral.
--   field_work_orders.vehicle_id, books_mileage.vehicle_id, field_material_orders.deliver_to_location_id  added links.
CREATE TABLE IF NOT EXISTS field_vehicles (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  number VARCHAR(20) NOT NULL DEFAULT '',
  plate VARCHAR(20) NOT NULL DEFAULT '',
  vin VARCHAR(32) NOT NULL DEFAULT '',
  year SMALLINT NULL,
  make VARCHAR(40) NOT NULL DEFAULT '',
  model VARCHAR(40) NOT NULL DEFAULT '',
  odometer INT NULL,
  driver_worker_id BIGINT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'active',
  insurance_expires_on DATE NULL,
  registration_expires_on DATE NULL,
  fixed_asset_id BIGINT NULL,
  location_id BIGINT NOT NULL,
  workspace_location_id INT NULL,
  notes VARCHAR(255) NOT NULL DEFAULT '',
  archived_at DATETIME(3) NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_vehicles_scope (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS field_stock_locations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  name VARCHAR(80) NOT NULL,
  job_id BIGINT NULL,
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS field_stock_levels (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  location_id BIGINT NOT NULL,
  on_hand_milli BIGINT NOT NULL DEFAULT 0,
  counted_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_stock_level (workspace_id, project_id, item_id, location_id),
  INDEX idx_field_stock_levels_loc (workspace_id, project_id, location_id)
);
CREATE TABLE IF NOT EXISTS field_par_lists (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  vehicle_id BIGINT NULL,
  archived_at DATETIME(3) NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS field_par_list_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  par_list_id BIGINT NOT NULL,
  item_id BIGINT NOT NULL,
  target_milli BIGINT NOT NULL,
  group_name VARCHAR(40) NOT NULL DEFAULT '',
  position INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS field_stock_transfers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  from_location_id BIGINT NULL,
  to_location_id BIGINT NULL,
  job_id BIGINT NULL,
  moved_on DATE NOT NULL,
  note VARCHAR(255) NOT NULL DEFAULT '',
  material_order_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_stock_transfers_job (workspace_id, project_id, job_id),
  INDEX idx_field_stock_transfers_day (workspace_id, project_id, moved_on)
);
CREATE TABLE IF NOT EXISTS field_stock_transfer_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  transfer_id BIGINT NOT NULL,
  item_id BIGINT NOT NULL,
  qty_milli BIGINT NOT NULL,
  delta_milli BIGINT NOT NULL DEFAULT 0,
  books_move_id BIGINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
ALTER TABLE field_work_orders ADD COLUMN vehicle_id BIGINT NULL;
ALTER TABLE books_mileage ADD COLUMN vehicle_id BIGINT NULL;
ALTER TABLE field_material_orders ADD COLUMN deliver_to_location_id BIGINT NULL;
