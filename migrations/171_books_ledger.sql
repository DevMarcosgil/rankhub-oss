-- 171_books_ledger.sql (Books P2 ledger core, 2026-10-07). Spec: docs/superpowers/specs/2026-10-07-books-app-design.md
-- ("Data model" 171, Decisions 3-4, "Close and audit"). Plan: docs/superpowers/plans/2026-10-07-books-p1-p2-shell-ledger.md.
-- resumable
-- books_accounts         the chart of accounts of one book (= one project). type asset|liability|equity|income|expense.
--                        detail_type names what an account is for; system accounts (is_system=1) resolve by it, never by
--                        name or number. Seeded from src/books/charts/{contractor,realtor}.json.
-- books_settings         one row per book: chart, closing date, fiscal year start month, default accounts, and the
--                        back-fill start (backfill_from): hooks post only once it is set (src/books/hooks.js).
-- books_journal          one row per entry. source_kind + source_id say which record it posts; source_seq counts re-posts
--                        of the same record (a bill paid, unpaid, paid again); reversal_of_id = the entry it reverses.
--                        All NOT NULL DEFAULT 0 so UNIQUE(project_id, source_kind, source_id, source_seq, reversal_of_id)
--                        is a real idempotency guard (MySQL lets a UNIQUE index hold any number of NULLs). manual
--                        entries carry their own id as source_id. locked = 1: no further reversal (reversed, or a reversal).
-- books_journal_lines    debit_cents / credit_cents (one of them > 0), basis accrual|cash|both. Immutable after posting
--                        except cleared_reconciliation_id (Reconcile, Books PR 4).
-- books_close_overrides  every post into a closed period, with who and why.
-- Money is BIGINT cents. No charset or collation clause on any table (test/schema.collation.test.js).
CREATE TABLE IF NOT EXISTS books_accounts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  number VARCHAR(8) NOT NULL,
  name VARCHAR(120) NOT NULL,
  type VARCHAR(10) NOT NULL,
  detail_type VARCHAR(32) NOT NULL DEFAULT '',
  parent_id BIGINT NULL,
  is_bank TINYINT NOT NULL DEFAULT 0,
  is_system TINYINT NOT NULL DEFAULT 0,
  active TINYINT NOT NULL DEFAULT 1,
  description VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_account_number (project_id, number),
  INDEX idx_books_accounts_scope (workspace_id, project_id, type)
);
CREATE TABLE IF NOT EXISTS books_settings (
  project_id INT PRIMARY KEY,
  workspace_id INT NOT NULL,
  chart VARCHAR(12) NOT NULL DEFAULT 'contractor',
  closing_date DATE NULL,
  fiscal_year_start TINYINT NOT NULL DEFAULT 1,
  default_income_account_id BIGINT NULL,
  default_expense_account_id BIGINT NULL,
  default_bank_account_id BIGINT NULL,
  backfill_from DATE NULL,
  backfilled_at DATETIME(3) NULL,
  backfill_counts TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS books_journal (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  entry_date DATE NOT NULL,
  memo VARCHAR(255) NOT NULL DEFAULT '',
  source_kind VARCHAR(16) NOT NULL,
  source_id BIGINT NOT NULL DEFAULT 0,
  source_seq INT NOT NULL DEFAULT 0,
  reversal_of_id BIGINT NOT NULL DEFAULT 0,
  posted_by INT NULL,
  locked TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_journal_source (project_id, source_kind, source_id, source_seq, reversal_of_id),
  INDEX idx_books_journal_date (workspace_id, project_id, entry_date, id)
);
CREATE TABLE IF NOT EXISTS books_journal_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  journal_id BIGINT NOT NULL,
  account_id BIGINT NOT NULL,
  debit_cents BIGINT NOT NULL DEFAULT 0,
  credit_cents BIGINT NOT NULL DEFAULT 0,
  basis VARCHAR(8) NOT NULL DEFAULT 'both',
  contact_id BIGINT NULL,
  vendor_id BIGINT NULL,
  job_id BIGINT NULL,
  location_id INT NULL,
  tax_rate_id BIGINT NULL,
  memo VARCHAR(255) NOT NULL DEFAULT '',
  cleared_reconciliation_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_books_lines_account (project_id, account_id, journal_id),
  INDEX idx_books_lines_journal (journal_id)
);
CREATE TABLE IF NOT EXISTS books_close_overrides (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  journal_id BIGINT NOT NULL,
  user_id INT NULL,
  reason VARCHAR(255) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_books_close_overrides (workspace_id, project_id, id)
);
