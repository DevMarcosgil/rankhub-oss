-- 225_books_bank.sql (Books PR 4: bank accounts, CSV/OFX import, rules, matcher, review, reconcile; 2026-10-10).
-- Spec: docs/superpowers/specs/2026-10-07-books-app-design.md ("Data model" 173_books_bank, "Bank import", "Reconcile").
-- Plan: docs/superpowers/plans/2026-10-10-books-p4-bank.md. The spec numbered this 173; 173 and 174 were taken on main
-- (exclusions/deposits, alerts) and 210-224 + 229 belong to the PM lane, so Bank is 225, the lowest free number at or above 225.
-- resumable
-- books_bank_accounts    a bank, savings, card or cash account of this book wrapping one is_bank ledger account (UNIQUE per
--                        book). opening_balance_cents / opening_on: the bank's own balance before the first reconciliation
--                        (0 when the ledger carries an opening-balance entry that gets ticked like any other line).
-- books_bank_imports     one row per committed file: format, the mapping used, counts, sha256 of the normalised text. The
--                        same file twice is refused by UNIQUE (project_id, bank_account_id, sha256). The file itself is never stored.
-- books_bank_lines       imported statement lines, signed like the ledger account (debit minus credit: money in positive on
--                        a bank, a card charge negative). status new|matched|added|excluded. dedupe_key = sha256 of account +
--                        FITID, else account + date + cents + payee + the nth identical line in the file.
--                        UNIQUE (project_id, bank_account_id, dedupe_key): importing a line twice adds nothing. An import never
--                        posts; a line reaches the ledger only through Match, Add, Transfer, or a rule with auto_add=1.
--                        journal_id / match_kind (ledger|deposit|bill|expense|transfer|add|rule) say what settled it.
-- books_bank_matches     which ledger line(s) a bank line settled. UNIQUE (project_id, journal_line_id): one ledger line is
--                        matched to one bank line, ever (a NOT NULL DEFAULT 0 journal_id on the line could not carry that key).
-- books_bank_rules       categorisation rules, first match by priority (lowest number first, then id). A rule suggests an
--                        account; with auto_add=1 (books.close only) a matching line is added at import through the same
--                        code as Add. 0 = none/all on every optional id and amount column. vendor_id waits for Books PR 5.
-- books_reconciliations  one statement per row: open (ticks in progress), finished (cleared lines locked), undone.
--                        adjustment_journal_id: the manual entry Finish posted for a non-zero difference (0 = none).
-- books_journal_lines.cleared_reconciliation_id already exists (171:82); this adds only the index Reconcile reads.
-- Money is BIGINT cents. No CHARACTER SET / COLLATE (test/schema.collation.test.js). One statement per object.
CREATE TABLE IF NOT EXISTS books_bank_accounts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  account_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'checking',
  last4 VARCHAR(4) NOT NULL DEFAULT '',
  opening_balance_cents BIGINT NOT NULL DEFAULT 0,
  opening_on DATE NULL,
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_bank_account (project_id, account_id),
  INDEX idx_books_bank_accounts_scope (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS books_bank_imports (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_account_id BIGINT NOT NULL,
  filename VARCHAR(255) NOT NULL DEFAULT '',
  format VARCHAR(4) NOT NULL,
  mapping TEXT NULL,
  rows_total INT NOT NULL DEFAULT 0,
  rows_new INT NOT NULL DEFAULT 0,
  rows_dup INT NOT NULL DEFAULT 0,
  rows_skipped INT NOT NULL DEFAULT 0,
  rows_auto_added INT NOT NULL DEFAULT 0,
  imported_by INT NULL,
  sha256 CHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_bank_import (project_id, bank_account_id, sha256),
  INDEX idx_books_bank_imports_scope (workspace_id, project_id, bank_account_id)
);
CREATE TABLE IF NOT EXISTS books_bank_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_account_id BIGINT NOT NULL,
  import_id BIGINT NOT NULL DEFAULT 0,
  posted_on DATE NOT NULL,
  amount_cents BIGINT NOT NULL,
  payee VARCHAR(255) NOT NULL DEFAULT '',
  memo VARCHAR(255) NOT NULL DEFAULT '',
  fitid VARCHAR(80) NOT NULL DEFAULT '',
  dedupe_key CHAR(64) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'new',
  journal_id BIGINT NOT NULL DEFAULT 0,
  match_kind VARCHAR(12) NOT NULL DEFAULT '',
  rule_id BIGINT NOT NULL DEFAULT 0,
  note VARCHAR(255) NOT NULL DEFAULT '',
  reviewed_by INT NULL,
  reviewed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_bank_line (project_id, bank_account_id, dedupe_key),
  INDEX idx_books_bank_lines_queue (workspace_id, project_id, bank_account_id, status, posted_on)
);
CREATE TABLE IF NOT EXISTS books_bank_matches (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_line_id BIGINT NOT NULL,
  journal_line_id BIGINT NOT NULL,
  amount_cents BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_bank_match (project_id, journal_line_id),
  INDEX idx_books_bank_matches_line (bank_line_id)
);
CREATE TABLE IF NOT EXISTS books_bank_rules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_account_id BIGINT NOT NULL DEFAULT 0,
  name VARCHAR(120) NOT NULL DEFAULT '',
  direction VARCHAR(3) NOT NULL DEFAULT 'any',
  contains VARCHAR(120) NOT NULL DEFAULT '',
  amount_min_cents BIGINT NOT NULL DEFAULT 0,
  amount_max_cents BIGINT NOT NULL DEFAULT 0,
  account_id BIGINT NOT NULL,
  vendor_id BIGINT NOT NULL DEFAULT 0,
  contact_id BIGINT NOT NULL DEFAULT 0,
  job_id BIGINT NOT NULL DEFAULT 0,
  auto_add TINYINT NOT NULL DEFAULT 0,
  priority INT NOT NULL DEFAULT 100,
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_books_bank_rules_scope (workspace_id, project_id, active, priority)
);
CREATE TABLE IF NOT EXISTS books_reconciliations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_account_id BIGINT NOT NULL,
  statement_end_on DATE NOT NULL,
  ending_balance_cents BIGINT NOT NULL,
  cleared_cents BIGINT NOT NULL DEFAULT 0,
  difference_cents BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(8) NOT NULL DEFAULT 'open',
  adjustment_journal_id BIGINT NOT NULL DEFAULT 0,
  started_by INT NULL,
  finished_by INT NULL,
  finished_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_books_recon_account (workspace_id, project_id, bank_account_id, status)
);
CREATE INDEX idx_books_lines_cleared ON books_journal_lines (project_id, cleared_reconciliation_id);
