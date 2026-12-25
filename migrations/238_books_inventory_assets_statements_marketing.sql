-- 238_books_inventory_assets_statements_marketing.sql (Books PR 7b).
-- Inventory, fixed assets, customer statement snapshots, and monthly marketing spend.
-- Every monetary value is integer cents. Posted journal lines remain immutable; corrections use the ledger reversal path.
-- resumable
CREATE TABLE IF NOT EXISTS books_inventory_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  sku VARCHAR(64) NOT NULL,
  name VARCHAR(120) NOT NULL,
  unit VARCHAR(24) NOT NULL DEFAULT 'each',
  on_hand_milli BIGINT NOT NULL DEFAULT 0,
  unit_cost_cents BIGINT NOT NULL DEFAULT 0,
  asset_account_id BIGINT NOT NULL,
  expense_account_id BIGINT NOT NULL,
  receipt_account_id BIGINT NOT NULL,
  reorder_at_milli BIGINT NOT NULL DEFAULT 0,
  location_id INT NOT NULL DEFAULT 0,
  archived_at DATETIME(3) NULL,
  created_by INT NULL,
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_inventory_sku (project_id, sku),
  INDEX idx_books_inventory_scope (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS books_inventory_moves (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  moved_on DATE NOT NULL,
  reason VARCHAR(12) NOT NULL,
  delta_milli BIGINT NOT NULL,
  value_cents BIGINT NOT NULL DEFAULT 0,
  job_id BIGINT NOT NULL DEFAULT 0,
  note VARCHAR(255) NOT NULL DEFAULT '',
  journal_id BIGINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_books_inventory_moves_item (workspace_id, project_id, item_id, id),
  INDEX idx_books_inventory_moves_journal (journal_id)
);
CREATE TABLE IF NOT EXISTS books_fixed_assets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  serial_no VARCHAR(80) NOT NULL DEFAULT '',
  acquired_on DATE NOT NULL,
  placed_in_service_on DATE NOT NULL,
  cost_cents BIGINT NOT NULL,
  salvage_cents BIGINT NOT NULL DEFAULT 0,
  useful_life_months SMALLINT NOT NULL,
  asset_account_id BIGINT NOT NULL,
  accumulated_account_id BIGINT NOT NULL,
  expense_account_id BIGINT NOT NULL,
  acquisition_account_id BIGINT NOT NULL,
  acquisition_journal_id BIGINT NOT NULL DEFAULT 0,
  disposed_on DATE NULL,
  disposal_journal_id BIGINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_books_fixed_assets_scope (workspace_id, project_id, disposed_on, id)
);
CREATE TABLE IF NOT EXISTS books_asset_depreciation_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  asset_id BIGINT NOT NULL,
  period CHAR(7) NOT NULL,
  amount_cents BIGINT NOT NULL,
  journal_id BIGINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_asset_depreciation_period (project_id, asset_id, period),
  INDEX idx_books_asset_depreciation_scope (workspace_id, project_id, asset_id)
);
CREATE TABLE IF NOT EXISTS books_statements (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  from_on DATE NOT NULL,
  to_on DATE NOT NULL,
  balance_cents BIGINT NOT NULL,
  statement_data MEDIUMTEXT NOT NULL,
  pdf_document_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_books_statements_scope (workspace_id, project_id, contact_id, id)
);
CREATE TABLE IF NOT EXISTS books_marketing_spend (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  month CHAR(7) NOT NULL,
  channel VARCHAR(80) NOT NULL,
  spend_cents BIGINT NOT NULL,
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_by INT NULL,
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_marketing_spend (project_id, month, channel),
  INDEX idx_books_marketing_scope (workspace_id, project_id, month)
);
