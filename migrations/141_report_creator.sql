-- 141_report_creator.sql: who made each report (PR #142 review blocker 1).
-- resumable
-- reports.created_by  the login that created the report. A share link, its CSV and the emailed copy render CRM money
--                     as this login: masked unless it holds money.view (src/tools/reports.js). NULL (reports made before
--                     141) renders masked. One ADD COLUMN; replaying it is skipped by the runner.
ALTER TABLE reports ADD COLUMN created_by INT NULL;
