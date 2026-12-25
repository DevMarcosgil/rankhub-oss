-- resumable
-- Shelf v1 (2026-12-18, plan §§2-8 roles, §9 categories, §11 variants/unique items,
-- §13 scan, §23/§35 purchase orders, §27-31 labels, §32 checkout/returns, §34 count
-- sessions, §39-40 reports): extends the Merch Wave 1 engine (migration 810) in place.
-- No second item/vendor/count substrate: every new table hangs off merch_items /
-- merch_locations / merch_departments / merch_vendors and every quantity change still
-- lands in merch_movements + merch_stock. Number 892: 885 was taken by the Codex
-- property stack (#910, 885_pm_review_sources), 886 by Office v1, 887 by Concierge
-- Plan B (live in the production tree), 888 by Net Life on main, 890 by W7 Stage 2
-- company templates and 891 by W7 Stage 3 agent market (both claimed on branches);
-- 892 is the first free slot past the highest claimed number, verified Dec 18
-- against origin/main, the production tree and the claimed branches.
ALTER TABLE merch_items ADD COLUMN IF NOT EXISTS description TEXT NULL;
ALTER TABLE merch_items ADD COLUMN IF NOT EXISTS photo_url VARCHAR(500) NULL;
ALTER TABLE merch_items ADD COLUMN IF NOT EXISTS category_id BIGINT NULL;
ALTER TABLE merch_items ADD COLUMN IF NOT EXISTS variant_of_id BIGINT NULL;
ALTER TABLE merch_items ADD COLUMN IF NOT EXISTS lot VARCHAR(80) NULL;
ALTER TABLE merch_items ADD COLUMN IF NOT EXISTS expiry_date DATE NULL;
ALTER TABLE merch_items ADD COLUMN IF NOT EXISTS bin_location VARCHAR(80) NULL;
ALTER TABLE merch_items ADD COLUMN IF NOT EXISTS reorder_up_to INT NOT NULL DEFAULT 0;
ALTER TABLE merch_items ADD COLUMN IF NOT EXISTS unique_number VARCHAR(64) NULL;

CREATE TABLE IF NOT EXISTS merch_categories (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  department_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_merch_categories_scope (workspace_id, project_id, department_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_tags (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  UNIQUE KEY uq_merch_tag (workspace_id, project_id, name)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_item_tags (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  tag_id BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, project_id, item_id, tag_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_item_vendors (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  vendor_id BIGINT NOT NULL,
  vendor_sku VARCHAR(80) NULL,
  lead_days INT NULL,
  is_primary TINYINT(1) NOT NULL DEFAULT 0,
  UNIQUE KEY uq_merch_item_vendor (workspace_id, project_id, item_id, vendor_id),
  INDEX idx_merch_item_vendors_item (workspace_id, project_id, item_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_location_reorder (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  location_id BIGINT NOT NULL,
  reorder_point INT NOT NULL DEFAULT 0,
  order_up_to INT NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, project_id, item_id, location_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_purchase_orders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  vendor_id BIGINT NULL,
  location_id BIGINT NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  expected_date DATE NULL,
  created_by BIGINT NULL,
  approved_by BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_merch_po_scope (workspace_id, project_id, status, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_po_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  po_id BIGINT NOT NULL,
  item_id BIGINT NOT NULL,
  qty_ordered INT NOT NULL,
  qty_received INT NOT NULL DEFAULT 0,
  qty_damaged INT NOT NULL DEFAULT 0,
  qty_wont_fulfill INT NOT NULL DEFAULT 0,
  unit_cost_cents BIGINT NOT NULL DEFAULT 0,
  INDEX idx_merch_po_lines (workspace_id, project_id, po_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_count_sessions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  location_id BIGINT NOT NULL,
  department_id BIGINT NULL,
  category_id BIGINT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'cycle',
  status VARCHAR(16) NOT NULL DEFAULT 'open',
  created_by BIGINT NULL,
  approved_by BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_merch_counts_scope (workspace_id, project_id, status, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_count_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  session_id BIGINT NOT NULL,
  item_id BIGINT NOT NULL,
  expected_qty INT NOT NULL DEFAULT 0,
  counted_qty INT NULL,
  counted_by BIGINT NULL,
  UNIQUE KEY uq_merch_count_line (workspace_id, project_id, session_id, item_id),
  INDEX idx_merch_count_lines (workspace_id, project_id, session_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_sales (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  location_id BIGINT NOT NULL,
  revenue_cents BIGINT NOT NULL DEFAULT 0,
  cost_cents BIGINT NOT NULL DEFAULT 0,
  margin_cents BIGINT NOT NULL DEFAULT 0,
  sold_by BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_merch_sales_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_sale_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  sale_id BIGINT NOT NULL,
  item_id BIGINT NOT NULL,
  qty INT NOT NULL,
  unit_price_cents BIGINT NOT NULL,
  unit_cost_cents BIGINT NOT NULL,
  INDEX idx_merch_sale_lines (workspace_id, project_id, sale_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_returns (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  sale_id BIGINT NULL,
  item_id BIGINT NOT NULL,
  location_id BIGINT NOT NULL,
  qty INT NOT NULL,
  disposition VARCHAR(16) NOT NULL,
  reason_code VARCHAR(32) NOT NULL,
  created_by BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_merch_returns_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS merch_shelf_roles (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id BIGINT NOT NULL,
  shelf_role VARCHAR(24) NOT NULL,
  PRIMARY KEY (workspace_id, project_id, user_id)
) ENGINE=InnoDB;
