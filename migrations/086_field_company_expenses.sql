-- resumable
-- Company expenses (2026-10-03): Accounts Payable bills that belong to no job (office, admin, a sub paid outside a
-- job). Kept in their own table so field_ap stays one-job-per-line and no job total, board value or per-job cost
-- ever counts them. payee keeps the sheet's Job ID cell when it held a name instead of a job. Money is cents;
-- NULL amount means the sheet row had none.
CREATE TABLE IF NOT EXISTS field_company_expenses (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  invoice_no VARCHAR(60) NOT NULL DEFAULT '',
  supplier VARCHAR(120) NOT NULL,
  payee VARCHAR(120) NOT NULL DEFAULT '',
  invoice_date DATE NULL,
  amount_cents BIGINT NULL,
  source VARCHAR(12) NOT NULL DEFAULT 'app',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_company_expenses_scope (workspace_id, project_id, invoice_date)
);
