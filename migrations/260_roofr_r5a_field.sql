-- resumable
-- Roofr lane R5a (2026-10-18): section subtotals in a proposal option, several people per role on a job. Additive and
-- replay-safe: one ADD COLUMN per statement (the runner skips a column that already exists), CREATE TABLE IF NOT EXISTS,
-- and a backfill guarded by NOT EXISTS. No MODIFY COLUMN, nothing dropped, nothing rewritten.
--   field_template_items.section  the section name a template line is grouped under inside its option ('' = none). A line
--                                 carries it into the proposal when the proposal is made, and the proposal shows one subtotal
--                                 per section. Proposals made before this migration have no section and render as before.
--   field_job_people              the people on a job, any number per role (sales_rep | crew | subcontractor). A row names a
--                                 login (user_id), a crew member or subcontractor (member_id, field_crew_members) or only a
--                                 typed name. user_id is what the assigned-jobs-only rule (src/field/job-access.js) reads,
--                                 so every login listed here sees the job. field_jobs.sales_rep / crew stay as the joined
--                                 names (boards, filters, reports and the sheet read them) and subcontractor_member_id stays
--                                 the first subcontractor. Nothing in those columns is changed by this migration.
--   Backfill: every job with a sales_rep, crew or subcontractor already typed gets one row for it, the text copied as it
--   stands (not split), so the single assignment each job had is kept exactly.
ALTER TABLE field_template_items ADD COLUMN section VARCHAR(80) NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS field_job_people (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  role VARCHAR(16) NOT NULL,
  user_id INT NULL,
  member_id BIGINT NULL,
  name VARCHAR(120) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_job_people_name (job_id, role, name),
  KEY idx_field_job_people_job (job_id, role, position),
  KEY idx_field_job_people_user (workspace_id, user_id),
  KEY idx_field_job_people_member (member_id)
);
INSERT INTO field_job_people (workspace_id, project_id, job_id, role, name, position)
  SELECT j.workspace_id, j.project_id, j.id, 'sales_rep', LEFT(TRIM(j.sales_rep), 120), 1 FROM field_jobs j
  WHERE TRIM(j.sales_rep) <> '' AND NOT EXISTS (SELECT 1 FROM field_job_people p WHERE p.job_id = j.id AND p.role = 'sales_rep');
INSERT INTO field_job_people (workspace_id, project_id, job_id, role, name, position)
  SELECT j.workspace_id, j.project_id, j.id, 'crew', LEFT(TRIM(j.crew), 120), 1 FROM field_jobs j
  WHERE TRIM(j.crew) <> '' AND NOT EXISTS (SELECT 1 FROM field_job_people p WHERE p.job_id = j.id AND p.role = 'crew');
INSERT INTO field_job_people (workspace_id, project_id, job_id, role, member_id, user_id, name, position)
  SELECT j.workspace_id, j.project_id, j.id, 'subcontractor', m.id, m.user_id, LEFT(CONCAT(m.name, IF(m.company <> '', CONCAT(' (', m.company, ')'), '')), 120), 1
  FROM field_jobs j JOIN field_crew_members m ON m.id = j.subcontractor_member_id
  WHERE NOT EXISTS (SELECT 1 FROM field_job_people p WHERE p.job_id = j.id AND p.role = 'subcontractor');
