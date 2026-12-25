-- 716_books_loans.sql (Closeout 3c #104).
-- Loan / debt records for a book: lender, principal, interest rate, payment amount and schedule
-- (frequency + start date), with the payoff figure (remaining balance) computed from the schedule.
-- Records only: nothing here posts to the ledger. Amounts are integer cents; the rate is annual basis points.
-- Additive + idempotent, MariaDB dialect.
CREATE TABLE IF NOT EXISTS books_loans (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  lender VARCHAR(120) NOT NULL DEFAULT '',
  principal_cents BIGINT NOT NULL,
  rate_bps INT NOT NULL DEFAULT 0,
  payment_cents BIGINT NOT NULL,
  frequency VARCHAR(12) NOT NULL DEFAULT 'monthly',
  start_date DATE NOT NULL,
  payments_made INT NOT NULL DEFAULT 0,
  archived_at DATETIME(3) NULL,
  created_by INT NULL,
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_books_loans_scope (workspace_id, project_id, archived_at)
);
