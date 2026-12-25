-- resumable
-- Checklists + time extras (2026-10-04): the remaining CompanyCam checklist rows and the time-tracking report and
-- reminders. One ADD COLUMN per statement so the runner can replay this file (an existing column is skipped).
--
-- Checklist items (template rows and the copies on a job) gain:
--   condition  JSON: show this item only when another item in the same checklist is done / not done, or holds a
--              value: {"item_position": 3, "when": "done" | "not_done" | "equals", "value": "X"}. NULL = always shown.
--              Progress counts visible items only.
--   kind       check (a box), text (free text answer), number (a number answer), photo (wants a photo; the camera
--              lane stores it later, nothing is stored here yet).
--   value      what was typed for a text / number item.
-- Templates gain:
--   shared     1 = every project in the workspace sees and can use it (edits stay with the owning project).
--   source     manual (typed), starter (the three roofing starters), ai (drafted with AI, then edited and saved).
-- field_time_reminders: in-app reminders for the crew (clock out, forgot to clock in, submit the week). The jobs
-- worker fires each one once per scheduled day and writes a field_notices row. Nothing is ever emailed or texted.
--   days holds two-letter codes ('mo,tu,we,th,fr,sa,su' is exactly 20 characters); the API speaks mon..sun.
ALTER TABLE field_checklist_template_items ADD COLUMN `condition` JSON NULL;
ALTER TABLE field_checklist_template_items ADD COLUMN kind ENUM('check','text','number','photo') NOT NULL DEFAULT 'check';
ALTER TABLE field_checklist_template_items ADD COLUMN value TEXT NULL;
ALTER TABLE field_checklist_items ADD COLUMN `condition` JSON NULL;
ALTER TABLE field_checklist_items ADD COLUMN kind ENUM('check','text','number','photo') NOT NULL DEFAULT 'check';
ALTER TABLE field_checklist_items ADD COLUMN value TEXT NULL;
ALTER TABLE field_checklist_templates ADD COLUMN shared TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_checklist_templates ADD COLUMN source VARCHAR(20) NOT NULL DEFAULT 'manual';
CREATE TABLE IF NOT EXISTS field_time_reminders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  worker_id BIGINT NULL,
  kind ENUM('clock_out','forgot_clock_in','weekly_submit') NOT NULL,
  at_time TIME NOT NULL,
  days VARCHAR(20) NOT NULL DEFAULT 'mo,tu,we,th,fr',
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  last_fired_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_time_reminders_scope (workspace_id, project_id, enabled)
);
CREATE TABLE IF NOT EXISTS field_notices (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NULL,
  worker_id BIGINT NULL,
  reminder_id BIGINT NULL,
  kind VARCHAR(24) NOT NULL,
  text VARCHAR(500) NOT NULL,
  href VARCHAR(255) NOT NULL DEFAULT '',
  read_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_notices_scope (workspace_id, project_id, read_at, id)
);
