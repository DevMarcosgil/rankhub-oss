-- resumable
-- Merch Wave 1 (plan §§0/9/11/12/24): the shared inventory engine for goods the business
-- sells (item_type='merch') and goods crews consume on jobs (item_type='stock_room').
-- One engine, two sections: quantities never mix in reports because every aggregate
-- groups by item_type. On-hand is a cache of the append-only movement ledger
-- (merch_movements) and is only ever changed inside the same transaction as its ledger row.
CREATE TABLE IF NOT EXISTS merch_locations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_merch_locations_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_departments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  location_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  default_markup_bps INT NULL,
  margin_floor_bps INT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_merch_departments_scope (workspace_id, project_id, location_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_vendors (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(160) NOT NULL,
  contact_name VARCHAR(120) NULL,
  email VARCHAR(190) NULL,
  phone VARCHAR(40) NULL,
  website VARCHAR(300) NULL,
  lead_days INT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_merch_vendors_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  sku VARCHAR(64) NOT NULL,
  name VARCHAR(200) NOT NULL,
  item_type VARCHAR(16) NOT NULL DEFAULT 'merch',
  department_id BIGINT NULL,
  vendor_id BIGINT NULL,
  cost_cents BIGINT NOT NULL DEFAULT 0,
  price_cents BIGINT NOT NULL DEFAULT 0,
  reorder_point INT NOT NULL DEFAULT 0,
  unit VARCHAR(24) NOT NULL DEFAULT 'each',
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_merch_item_sku (workspace_id, project_id, sku),
  INDEX idx_merch_items_scope (workspace_id, project_id, item_type, id),
  INDEX idx_merch_items_department (workspace_id, project_id, department_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_item_barcodes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  barcode VARCHAR(64) NOT NULL,
  is_primary TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_merch_barcode (workspace_id, project_id, barcode),
  INDEX idx_merch_barcodes_item (workspace_id, project_id, item_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_stock (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  location_id BIGINT NOT NULL,
  on_hand INT NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, item_id, location_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_receipts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  vendor_id BIGINT NULL,
  location_id BIGINT NOT NULL,
  reference VARCHAR(100) NULL,
  received_by BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_merch_receipts_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_receipt_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  receipt_id BIGINT NOT NULL,
  item_id BIGINT NOT NULL,
  qty INT NOT NULL,
  unit_cost_cents BIGINT NOT NULL,
  INDEX idx_merch_receipt_lines (workspace_id, project_id, receipt_id)
) ENGINE=InnoDB;

-- Append-only: rows are never updated or deleted. qty_delta is signed; a sale is negative.
-- price_change rows carry price_before_cents/price_after_cents and qty_delta 0.
-- count rows carry counted_qty and the variance in qty_delta.
CREATE TABLE IF NOT EXISTS merch_movements (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  location_id BIGINT NULL,
  kind VARCHAR(16) NOT NULL,
  qty_delta INT NOT NULL DEFAULT 0,
  qty_after INT NULL,
  counted_qty INT NULL,
  unit_cost_cents BIGINT NULL,
  unit_price_cents BIGINT NULL,
  price_before_cents BIGINT NULL,
  price_after_cents BIGINT NULL,
  reason VARCHAR(200) NULL,
  ref_type VARCHAR(24) NULL,
  ref_id BIGINT NULL,
  actor_user_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_merch_movements_item (workspace_id, project_id, item_id, id),
  INDEX idx_merch_movements_location (workspace_id, project_id, location_id, id)
) ENGINE=InnoDB;
