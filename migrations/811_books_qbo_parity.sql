-- 811_books_qbo_parity.sql (QuickBooks parity, 2026-12-14). Sales-tax periods, payroll register,
-- purchase orders, sales receipts and the dunning (reminder) queue for Books. Additive only.
-- Money is BIGINT cents. No CHARACTER SET / COLLATE. Filing and payment stay external/record-only:
-- these tables record what was collected, owed, filed and paid; nothing here files or pays.
-- resumable
CREATE TABLE IF NOT EXISTS books_tax_periods (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  agency VARCHAR(120) NOT NULL DEFAULT '',
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  collected_cents BIGINT NOT NULL DEFAULT 0,
  paid_cents BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'open',
  filed_on DATE NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_books_tax_periods_scope (workspace_id, project_id, period_end)
);
CREATE TABLE IF NOT EXISTS books_payroll_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  run_date DATE NOT NULL,
  period_start DATE NULL,
  period_end DATE NULL,
  gross_cents BIGINT NOT NULL DEFAULT 0,
  withholding_cents BIGINT NOT NULL DEFAULT 0,
  employer_tax_cents BIGINT NOT NULL DEFAULT 0,
  net_cents BIGINT NOT NULL DEFAULT 0,
  journal_id BIGINT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_books_payroll_scope (workspace_id, project_id, run_date)
);
CREATE TABLE IF NOT EXISTS books_payroll_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  run_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  payee_name VARCHAR(160) NOT NULL DEFAULT '',
  payee_vendor_id BIGINT NULL,
  job_id BIGINT NULL,
  gross_cents BIGINT NOT NULL DEFAULT 0,
  withholding_cents BIGINT NOT NULL DEFAULT 0,
  employer_tax_cents BIGINT NOT NULL DEFAULT 0,
  net_cents BIGINT NOT NULL DEFAULT 0,
  INDEX idx_books_payroll_lines_run (run_id)
);
CREATE TABLE IF NOT EXISTS books_purchase_orders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  vendor_id BIGINT NULL,
  supplier VARCHAR(160) NOT NULL DEFAULT '',
  job_id BIGINT NULL,
  po_date DATE NOT NULL,
  expected_date DATE NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'open',
  total_cents BIGINT NOT NULL DEFAULT 0,
  bill_kind VARCHAR(20) NULL,
  bill_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_books_po_scope (workspace_id, project_id, po_date)
);
CREATE TABLE IF NOT EXISTS books_po_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  po_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  description VARCHAR(255) NOT NULL DEFAULT '',
  account_id BIGINT NULL,
  qty DECIMAL(12,2) NOT NULL DEFAULT 1,
  unit_cents BIGINT NOT NULL DEFAULT 0,
  amount_cents BIGINT NOT NULL DEFAULT 0,
  INDEX idx_books_po_lines_po (po_id)
);
CREATE TABLE IF NOT EXISTS books_sales_receipts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  receipt_date DATE NOT NULL,
  party VARCHAR(160) NOT NULL DEFAULT '',
  job_id BIGINT NULL,
  subtotal_cents BIGINT NOT NULL DEFAULT 0,
  tax_cents BIGINT NOT NULL DEFAULT 0,
  total_cents BIGINT NOT NULL DEFAULT 0,
  journal_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_books_receipts_scope (workspace_id, project_id, receipt_date)
);
CREATE TABLE IF NOT EXISTS books_dunning (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_kind VARCHAR(20) NOT NULL DEFAULT 'ar',
  item_id BIGINT NOT NULL,
  party VARCHAR(160) NOT NULL DEFAULT '',
  balance_cents BIGINT NOT NULL DEFAULT 0,
  age_days INT NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_by INT NULL,
  sent_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_dunning_item (project_id, item_kind, item_id, status),
  INDEX idx_books_dunning_scope (workspace_id, project_id, status)
);
