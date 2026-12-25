-- 173_books_exclusions.sql (Books: click any entry, edit or remove it, 2026-10-08).
-- resumable
-- books_exclusions       a source record (source_kind + source_id) the owner removed from Books with a reason
--                        (Books › Journal entry › Remove from Books, books.close). Its live entry was reversed when
--                        the row was written; while the row exists ledger.post() posts nothing more for that source,
--                        so the back-fill, the posting hooks and Repost differences skip it. "Include again" deletes
--                        the row (audited in crm_activity) and re-runs the record's posting hook.
--                        UNIQUE (project_id, source_kind, source_id): every column NOT NULL, so the key is real.
-- books_journal.replaces_id  a manual entry posted by "Edit" carries the id of the entry it replaces (that entry is
--                        reversed in the same transaction). 0 = replaces nothing. Not in any UNIQUE key.
-- books_deposit_lines    which payment (source_kind payment | ar_payment + source_id) a bank deposit took out of 1050
--                        Undeposited Funds (src/books/deposits.js). UNIQUE (project_id, source_kind, source_id): a
--                        payment is deposited once; undoing the deposit reverses its entry and deletes its lines.
-- books_settings.payments_to_bank  1 = new payments post Dr the default bank instead of Dr Undeposited Funds.
-- No CHARACTER SET / COLLATE (test/schema.collation.test.js). One ADD COLUMN per statement.
CREATE TABLE IF NOT EXISTS books_exclusions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source_kind VARCHAR(16) NOT NULL,
  source_id BIGINT NOT NULL DEFAULT 0,
  journal_id BIGINT NOT NULL DEFAULT 0,
  reversal_id BIGINT NOT NULL DEFAULT 0,
  reason VARCHAR(255) NOT NULL,
  user_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_exclusion (project_id, source_kind, source_id),
  INDEX idx_books_exclusions_scope (workspace_id, project_id)
);
ALTER TABLE books_journal ADD COLUMN replaces_id BIGINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS books_deposit_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  deposit_journal_id BIGINT NOT NULL DEFAULT 0,
  source_kind VARCHAR(16) NOT NULL,
  source_id BIGINT NOT NULL DEFAULT 0,
  amount_cents BIGINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_deposit_source (project_id, source_kind, source_id),
  INDEX idx_books_deposit_journal (deposit_journal_id)
);
ALTER TABLE books_settings ADD COLUMN payments_to_bank TINYINT NOT NULL DEFAULT 0;
