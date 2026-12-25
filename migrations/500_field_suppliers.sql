-- resumable
-- Supplier records with branches (Roofr RX-w4-28, 2026-11-23). Additive. Nothing is seeded: no supplier, account
-- number, address or contact is invented. The owner types each one on the Catalog page.
--
-- field_suppliers         one row per supplier name in a project: account number, order email, phone, notes.
-- field_supplier_branches the pickup branches of a supplier, each with its address and phone.
-- A material order's branch pickup can take its address from a branch. A supplier email draft fills To with the
-- supplier's order email and adds the account number. Drafts are still never sent from here.
CREATE TABLE IF NOT EXISTS field_suppliers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  account_number VARCHAR(60) NULL,
  order_email VARCHAR(190) NULL,
  phone VARCHAR(40) NULL,
  notes VARCHAR(500) NULL,
  archived TINYINT(1) NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_suppliers_name (workspace_id, project_id, name)
);
CREATE TABLE IF NOT EXISTS field_supplier_branches (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  supplier_id BIGINT NOT NULL,
  name VARCHAR(80) NOT NULL,
  address VARCHAR(255) NOT NULL,
  phone VARCHAR(40) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_supplier_branches (workspace_id, project_id, supplier_id)
);
