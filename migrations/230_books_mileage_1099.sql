-- 230_books_mileage_1099.sql (Books PR 6a: mileage log and 1099 tracking, 2026-10-11).
-- Spec: docs/superpowers/specs/2026-10-07-books-app-design.md ("Data model" 174_books_vendors_mileage_receipts:
-- books_mileage_rates, books_mileage and the books_vendors 1099 fields. Decisions 7 and 7a). Plan:
-- docs/superpowers/plans/2026-10-11-books-p6a-mileage-1099.md. The spec numbered these 174/175. On main 174 is
-- 174_books_alerts.sql, 210-224 and 229 belong to the PM lane, 225-228 are taken, so this is 230. Sales tax periods (the
-- spec's 175) wait for spec open question 3 and are not here.
-- resumable
-- books_mileage_rates   the IRS business standard mileage rate of a book by effective date. rate_hundredths = hundredths
--                       of a cent per mile (72.5 cents = 7250). source_url = the irs.gov page it was read from. A trip
--                       takes the latest rate on or before its date inside its own calendar year (src/books/mileage-rates.js).
-- books_mileage         one trip: date, job (NULL = none), from / to, miles in tenths, business purpose, business 1 or 0
--                       (personal trips are logged with no deduction), the rate used (0 = none), the deduction in cents,
--                       vehicle, driver, and the live journal entry ([both] Dr Mileage, Cr Owner's Equity. 0 = none).
-- books_vendors         + track_1099, tax_id_last4 (never the full tax ID), w9_document_id (a field_documents id, 0 = none).
-- The two 2026 rates go into every existing book (new books get them from src/books/charts.js seedChart): 7250 from
-- 2026-01-01 (IR-2025-128) and 7600 from 2026-07-01 (Announcement 2026-11, IRB 2026-29), both read on
-- https://www.irs.gov/tax-professionals/standard-mileage-rates on 2026-10-11.
-- Money is BIGINT cents. No CHARACTER SET / COLLATE (test/schema.collation.test.js). One statement per object.
CREATE TABLE IF NOT EXISTS books_mileage_rates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  effective_from DATE NOT NULL,
  rate_hundredths INT NOT NULL,
  source_url VARCHAR(255) NOT NULL DEFAULT '',
  source_label VARCHAR(80) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_mileage_rate (project_id, effective_from),
  INDEX idx_books_mileage_rates_scope (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS books_mileage (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  trip_on DATE NOT NULL,
  job_id BIGINT NULL,
  from_text VARCHAR(160) NOT NULL DEFAULT '',
  to_text VARCHAR(160) NOT NULL DEFAULT '',
  miles_tenths INT NOT NULL,
  purpose VARCHAR(255) NOT NULL DEFAULT '',
  business TINYINT NOT NULL DEFAULT 1,
  rate_id BIGINT NOT NULL DEFAULT 0,
  deduction_cents BIGINT NOT NULL DEFAULT 0,
  vehicle VARCHAR(60) NOT NULL DEFAULT '',
  driver_user_id INT NULL,
  journal_id BIGINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_books_mileage_trips (workspace_id, project_id, trip_on),
  INDEX idx_books_mileage_job (project_id, job_id),
  INDEX idx_books_mileage_driver (project_id, driver_user_id, trip_on)
);
ALTER TABLE books_vendors ADD COLUMN track_1099 TINYINT NOT NULL DEFAULT 0;
ALTER TABLE books_vendors ADD COLUMN tax_id_last4 VARCHAR(4) NOT NULL DEFAULT '';
ALTER TABLE books_vendors ADD COLUMN w9_document_id BIGINT NOT NULL DEFAULT 0;
INSERT IGNORE INTO books_mileage_rates (workspace_id, project_id, effective_from, rate_hundredths, source_url, source_label) SELECT workspace_id, project_id, '2026-01-01', 7250, 'https://www.irs.gov/newsroom/irs-sets-2026-business-standard-mileage-rate-at-725-cents-per-mile-up-25-cents', 'IR-2025-128' FROM books_settings;
INSERT IGNORE INTO books_mileage_rates (workspace_id, project_id, effective_from, rate_hundredths, source_url, source_label) SELECT workspace_id, project_id, '2026-07-01', 7600, 'https://www.irs.gov/irb/2026-29_irb', 'Announcement 2026-11 (IRB 2026-29)' FROM books_settings;
