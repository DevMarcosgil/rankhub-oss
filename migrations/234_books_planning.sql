-- 234_books_planning.sql (Books PR 7a: budgets, the cash forecast, recurring entries, 2026-10-12).
-- Spec: docs/superpowers/specs/2026-10-07-books-app-design.md ("Data model" 176_books_planning: books_budgets,
-- books_forecast_assumptions, books_recurring. "Flows" Forecast). Plan:
-- docs/superpowers/plans/2026-10-12-books-p7a-budgets-forecast-recurring.md. The spec numbered this 176. Every Books
-- migration since 225 takes the next number above the highest on any branch (233 is books_bank_sheet), so this is 234.
-- Inventory, fixed assets, statements and marketing ROI (the spec's 177) are not here.
-- resumable
-- books_budgets               one income or expense account, one fiscal year, one job and one location (0 = the whole
--                             book), twelve signed amounts in cents. m01 is the first month of the fiscal year
--                             (books_settings.fiscal_year_start). A row of twelve zeros and no note is deleted.
-- books_forecast_assumptions  one row per book: weeks shown, the share of open A/R expected in (basis points), days
--                             customers pay late, bills paid on the due date or early, recurring entries in or out.
-- books_recurring             a bill, expense or journal template. scheduled posts on its dates, reminder shows as due
--                             and never posts by itself, unscheduled posts only on Create now. start_on is the rule's
--                             first date, next_on the next occurrence (NULL = none left or unscheduled).
-- books_recurring_runs        one row per occurrence made (UNIQUE: an occurrence is made once) and the record it made.
-- Money is BIGINT cents. No CHARACTER SET / COLLATE (test/schema.collation.test.js). No nullable column in a UNIQUE key.
CREATE TABLE IF NOT EXISTS books_budgets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  fiscal_year SMALLINT NOT NULL,
  account_id BIGINT NOT NULL,
  job_id BIGINT NOT NULL DEFAULT 0,
  location_id BIGINT NOT NULL DEFAULT 0,
  m01_cents BIGINT NOT NULL DEFAULT 0,
  m02_cents BIGINT NOT NULL DEFAULT 0,
  m03_cents BIGINT NOT NULL DEFAULT 0,
  m04_cents BIGINT NOT NULL DEFAULT 0,
  m05_cents BIGINT NOT NULL DEFAULT 0,
  m06_cents BIGINT NOT NULL DEFAULT 0,
  m07_cents BIGINT NOT NULL DEFAULT 0,
  m08_cents BIGINT NOT NULL DEFAULT 0,
  m09_cents BIGINT NOT NULL DEFAULT 0,
  m10_cents BIGINT NOT NULL DEFAULT 0,
  m11_cents BIGINT NOT NULL DEFAULT 0,
  m12_cents BIGINT NOT NULL DEFAULT 0,
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_by INT NULL,
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_budget (project_id, fiscal_year, account_id, job_id, location_id),
  INDEX idx_books_budgets_scope (workspace_id, project_id, fiscal_year)
);
CREATE TABLE IF NOT EXISTS books_forecast_assumptions (
  project_id INT PRIMARY KEY,
  workspace_id INT NOT NULL,
  horizon_weeks TINYINT NOT NULL DEFAULT 13,
  collect_pct_bp INT NOT NULL DEFAULT 9000,
  ar_slip_days SMALLINT NOT NULL DEFAULT 7,
  ap_pay_on VARCHAR(8) NOT NULL DEFAULT 'due',
  include_recurring TINYINT NOT NULL DEFAULT 1,
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS books_recurring (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  kind VARCHAR(8) NOT NULL,
  mode VARCHAR(12) NOT NULL DEFAULT 'scheduled',
  rrule VARCHAR(400) NOT NULL DEFAULT '',
  start_on DATE NULL,
  next_on DATE NULL,
  end_on DATE NULL,
  template TEXT NOT NULL,
  amount_cents BIGINT NOT NULL DEFAULT 0,
  last_run_on DATE NULL,
  last_error VARCHAR(255) NOT NULL DEFAULT '',
  active TINYINT NOT NULL DEFAULT 1,
  created_by INT NULL,
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_books_recurring_scope (workspace_id, project_id, active, next_on),
  INDEX idx_books_recurring_due (active, mode, next_on)
);
CREATE TABLE IF NOT EXISTS books_recurring_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  recurring_id BIGINT NOT NULL,
  occurrence_on DATE NOT NULL,
  record_kind VARCHAR(8) NOT NULL DEFAULT '',
  record_id BIGINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_recurring_run (recurring_id, occurrence_on),
  INDEX idx_books_recurring_runs_scope (workspace_id, project_id, id)
);
