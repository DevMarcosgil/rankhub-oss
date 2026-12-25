-- 226_books_payables.sql (Books PR 5: vendors, bills, approvals, receipts; 2026-10-11).
-- Spec: docs/superpowers/specs/2026-10-07-books-app-design.md ("Data model" 174_books_vendors_mileage_receipts: books_vendors and
-- books_receipts; "Bills"; "Receipts"). Plan: docs/superpowers/plans/2026-10-11-books-p5-payables.md. The spec numbered this 174;
-- 174 is 174_books_alerts.sql on main, 210-224 and 229 belong to the PM lane and 225 is Books PR 4, so payables is 226.
-- resumable
-- books_vendors         one row per supplier of a book. UNIQUE (project_id, name): the database collation folds case, so
--                       "ABC Supply" and "abc supply" are one vendor. terms_days sets a new bill's due date (invoice date +
--                       terms). default_account_id: the expense account a new bill of this vendor posts to (0 = the
--                       book's default). COI and license expiry drive the vendor flags. The 1099 fields (track_1099,
--                       tax_id_last4, w9_document_id) arrive with Books PR 6. archived_at hides a vendor from pickers.
-- books_receipts        the receipt inbox: a Camera photo tagged Receipt (photo_id) or a Documents file (document_id),
--                       0 = none. UNIQUE (project_id, photo_id, document_id): one receipt per photo or file. status
--                       new|proposed (the AI read it, a person has not confirmed)|linked (Confirm created the bill named by
--                       linked_kind ap|expense and linked_id)|discarded. Nothing is saved to a bill before Confirm.
-- books_bill_approvals  one decision per approver per bill (bill_kind ap = field_ap, expense = field_company_expenses).
-- books_settings        bill_approval_on, bill_approval_min_cents, bill_approvals_needed, bill_approval_group_id (0 = the
--                       books.close holders approve). Off by default: no bill waits for anyone until an owner turns it on.
-- field_ap / field_company_expenses already carry vendor_id, due_date, account_id, receipt_id, kind, approval, paid_method,
-- paid_bank_account_id (migration 172); this adds their vendor index and links every existing row to a back-filled vendor.
-- Money is BIGINT cents. No CHARACTER SET / COLLATE (test/schema.collation.test.js). One statement per object.
CREATE TABLE IF NOT EXISTS books_vendors (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  company VARCHAR(120) NOT NULL DEFAULT '',
  email VARCHAR(254) NOT NULL DEFAULT '',
  phone VARCHAR(40) NOT NULL DEFAULT '',
  address VARCHAR(255) NOT NULL DEFAULT '',
  terms_days INT NOT NULL DEFAULT 30,
  default_account_id BIGINT NOT NULL DEFAULT 0,
  coi_document_id BIGINT NOT NULL DEFAULT 0,
  coi_expires_on DATE NULL,
  license_no VARCHAR(60) NOT NULL DEFAULT '',
  license_expires_on DATE NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_vendor_name (project_id, name),
  INDEX idx_books_vendors_scope (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS books_receipts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  photo_id BIGINT NOT NULL DEFAULT 0,
  document_id BIGINT NOT NULL DEFAULT 0,
  job_id BIGINT NULL,
  vendor_text VARCHAR(120) NOT NULL DEFAULT '',
  receipt_on DATE NULL,
  amount_cents BIGINT NULL,
  tax_cents BIGINT NULL,
  method VARCHAR(10) NOT NULL DEFAULT '',
  ai_json TEXT NULL,
  ai_read_at DATETIME(3) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'new',
  linked_kind VARCHAR(8) NOT NULL DEFAULT '',
  linked_id BIGINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  confirmed_by INT NULL,
  confirmed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_receipt_source (project_id, photo_id, document_id),
  INDEX idx_books_receipts_queue (workspace_id, project_id, status, id)
);
CREATE TABLE IF NOT EXISTS books_bill_approvals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bill_kind VARCHAR(8) NOT NULL,
  bill_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  decision VARCHAR(10) NOT NULL,
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_bill_approval (project_id, bill_kind, bill_id, user_id),
  INDEX idx_books_bill_approvals_bill (workspace_id, project_id, bill_kind, bill_id)
);
ALTER TABLE books_settings ADD COLUMN bill_approval_on TINYINT NOT NULL DEFAULT 0;
ALTER TABLE books_settings ADD COLUMN bill_approval_min_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE books_settings ADD COLUMN bill_approvals_needed INT NOT NULL DEFAULT 1;
ALTER TABLE books_settings ADD COLUMN bill_approval_group_id BIGINT NOT NULL DEFAULT 0;
CREATE INDEX idx_field_ap_vendor ON field_ap (project_id, vendor_id);
CREATE INDEX idx_field_company_expenses_vendor ON field_company_expenses (project_id, vendor_id);
INSERT IGNORE INTO books_vendors (workspace_id, project_id, name) SELECT DISTINCT workspace_id, project_id, TRIM(supplier) FROM field_ap WHERE TRIM(supplier) <> '';
INSERT IGNORE INTO books_vendors (workspace_id, project_id, name) SELECT DISTINCT workspace_id, project_id, TRIM(supplier) FROM field_company_expenses WHERE TRIM(supplier) <> '';
UPDATE field_ap a JOIN books_vendors v ON v.project_id=a.project_id AND v.workspace_id=a.workspace_id AND v.name=TRIM(a.supplier) SET a.vendor_id=v.id WHERE a.vendor_id IS NULL;
UPDATE field_company_expenses e JOIN books_vendors v ON v.project_id=e.project_id AND v.workspace_id=e.workspace_id AND v.name=TRIM(e.supplier) SET e.vendor_id=v.id WHERE e.vendor_id IS NULL;
