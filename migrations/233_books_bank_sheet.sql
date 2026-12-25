-- 233_books_bank_sheet.sql (Books bank -> Google Sheet two-way feed; 2026-10-11). Code: src/books/bank-sheet.js.
-- One RankHub-owned tab per bank account in the project's Roofing Books sheet ("Bank Feed – <bank> ...<last4>"): every
-- imported line is written there; the review cells (Status, Category, Job ID, Note, Match) edited in the sheet are applied
-- through the same review code as the Bank Review page. Number 233: 225/226 Books, 227-232 taken (PM lane, 230 Books
-- mileage on its branch), 233 is the lowest free number.
-- resumable
-- books_bank_sheets      one row per synced bank account: sheet id, tab title, enabled, who enabled it (sheet edits are
--                        applied with that user's permissions), the Drive version and app signature last seen, backoff.
-- books_bank_sheet_rows  per line: the review values both sides last agreed on (base of the three-way merge). Never a
--                        row number as identity: the RankHub Line ID column is the key, read fresh every pass.
-- No CHARACTER SET / COLLATE (test/schema.collation.test.js). One statement per object.
CREATE TABLE IF NOT EXISTS books_bank_sheets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_account_id BIGINT NOT NULL,
  spreadsheet_id VARCHAR(128) NOT NULL DEFAULT '',
  tab_title VARCHAR(100) NOT NULL DEFAULT '',
  enabled TINYINT NOT NULL DEFAULT 0,
  enabled_by INT NULL,
  last_version VARCHAR(40) NOT NULL DEFAULT '',
  app_sig VARCHAR(120) NOT NULL DEFAULT '',
  last_full_at DATETIME(3) NULL,
  last_sync_at DATETIME(3) NULL,
  next_try_at DATETIME(3) NULL,
  backoff_s INT NOT NULL DEFAULT 0,
  last_error VARCHAR(500) NOT NULL DEFAULT '',
  last_result VARCHAR(1000) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_bank_sheet (project_id, bank_account_id),
  INDEX idx_books_bank_sheets_scope (workspace_id, project_id),
  INDEX idx_books_bank_sheets_enabled (enabled)
);
CREATE TABLE IF NOT EXISTS books_bank_sheet_rows (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  sheet_id BIGINT NOT NULL,
  project_id INT NOT NULL,
  bank_line_id BIGINT NOT NULL,
  base TEXT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_bank_sheet_row (sheet_id, bank_line_id),
  INDEX idx_books_bank_sheet_rows_project (project_id)
);
