-- 213_books_accounting_basis.sql (2026-10-09). Books reports open on Cash unless the owner picks Accrual.
-- resumable
-- books_settings.accounting_basis  cash | accrual. Home, the chart, the register, Trial Balance, General Ledger
--                        and Alerts read this when the page has no ?basis=. The report dropdown still passes ?basis=
--                        and wins for that view. Posting is unchanged: every entry still records accrual, cash and
--                        both lines (src/books/hooks.js), so switching the setting only changes which lines a report
--                        reads. DEFAULT cash applies to books that already exist and to a chart set up later.
-- No CHARACTER SET / COLLATE (test/schema.collation.test.js). One ADD COLUMN per statement.
ALTER TABLE books_settings ADD COLUMN accounting_basis VARCHAR(8) NOT NULL DEFAULT 'cash';
