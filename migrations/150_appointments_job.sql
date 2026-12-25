-- 150_appointments_job.sql (Field quick wins, 2026-10-07): an appointment booked from a job page knows its job and who
-- goes; a job task can be skipped instead of done. Brief: docs/program/field-requests-2026-10-07.md items B and C
-- (program worktree). Plan: docs/superpowers/plans/2026-10-07-field-quickwins.md.
-- resumable
-- crm_appointments.job_id            the field_jobs row the appointment is for (NULL = a plain CRM appointment)
-- crm_appointments.assigned_user_id  who goes (users.id; NULL = the calendar owner, as before)
-- crm_tasks.skipped_at               set together with completed_at when a task is skipped rather than done
-- Plain index only: nullable columns are never part of a UNIQUE key. No data statements.
-- No CHARACTER SET / COLLATE here (test/schema.collation.test.js).
ALTER TABLE crm_appointments ADD COLUMN job_id BIGINT NULL;
ALTER TABLE crm_appointments ADD COLUMN assigned_user_id INT NULL;
ALTER TABLE crm_appointments ADD INDEX idx_crm_appts_job (workspace_id, job_id, start_ms);
ALTER TABLE crm_tasks ADD COLUMN skipped_at DATETIME NULL;
