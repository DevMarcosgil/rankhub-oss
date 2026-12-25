-- resumable
-- JobNimbus batch 2 (2026-10-04, marco-66 jn105): contact extras, task extras, the month/agenda calendar and the
-- map view. One ADD COLUMN per statement so the runner can replay this file (an existing column is skipped).
--
-- crm_contacts gains the JobNimbus contact record: a structured address (US or Canada), a geo point, three typed
--   phones beside the existing `phone`, a description and a contact workflow status (status_key, one of the rows in
--   crm_contact_statuses for the project: Lead -> Contacted -> Appointment Set -> Estimate Sent -> Customer, or Lost /
--   Inactive). The lists are seeded by code the first time a project reads them (same pattern as ensurePipeline).
-- crm_contact_relations: "related contacts" (spouse, tenant, adjuster, referred by...), one row per direction.
-- crm_custom_fields.required: a required field refuses an empty save. field_type 'currency' is a new value of the
--   existing VARCHAR(12) column (stored as a decimal string with two places).
-- crm_lead_sources: the admin-defined lead source list per project, seeded here from what contacts and jobs already
--   carry (INSERT IGNORE on the unique key keeps the replay clean).
-- crm_workspace_settings: display_name_format (first_last | last_first | company_first) and the calendar's visible
--   hours. One row per workspace, created on first save.
-- crm_tasks gains job_id (a task on a job), task_type_id (crm_task_types, seeded Call / Email / Meeting / Site Visit /
--   Follow-up / To-do per project), priority, parent_task_id (one level of subtasks), description, recurrence (JSON
--   {freq: daily|weekly|monthly, interval, until}) and reminder_at (the follow-up job fires at reminder_at when set,
--   else at due_at; reminded_at is the flag, nothing is sent).
-- crm_calendar_colors: the colour token per user or crew on the shared calendar (a key such as c3 -> --chart-3;
--   never a literal colour, so the CSS token rule holds).
-- crm_ics_tokens: one revocable token per user for the read-only /ics/<token>.ics feed.
-- crm_appointments.reminder_draft_id: the customer reminder draft (crm_messages row) made 24 h before the
--   appointment by the crm_appointment_reminders job. A draft, never a send.
ALTER TABLE crm_contacts ADD COLUMN address_line1 VARCHAR(160) NOT NULL DEFAULT '';
ALTER TABLE crm_contacts ADD COLUMN address_line2 VARCHAR(160) NOT NULL DEFAULT '';
ALTER TABLE crm_contacts ADD COLUMN city VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE crm_contacts ADD COLUMN state VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE crm_contacts ADD COLUMN postal VARCHAR(12) NOT NULL DEFAULT '';
ALTER TABLE crm_contacts ADD COLUMN country CHAR(2) NOT NULL DEFAULT 'US';
ALTER TABLE crm_contacts ADD COLUMN lat DECIMAL(9,6) NULL;
ALTER TABLE crm_contacts ADD COLUMN lng DECIMAL(9,6) NULL;
ALTER TABLE crm_contacts ADD COLUMN phone_mobile VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE crm_contacts ADD COLUMN phone_work VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE crm_contacts ADD COLUMN phone_other VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE crm_contacts ADD COLUMN description TEXT NULL;
ALTER TABLE crm_contacts ADD COLUMN status_key VARCHAR(40) NOT NULL DEFAULT 'lead';
CREATE INDEX idx_crm_contacts_status ON crm_contacts (workspace_id, project_id, status_key);
CREATE INDEX idx_crm_contacts_city ON crm_contacts (workspace_id, project_id, city);
CREATE TABLE IF NOT EXISTS crm_contact_statuses (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  status_key VARCHAR(40) NOT NULL,
  label VARCHAR(60) NOT NULL,
  kind ENUM('open','won','lost') NOT NULL DEFAULT 'open',
  position INT NOT NULL DEFAULT 0,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_contact_status (project_id, status_key),
  INDEX idx_crm_contact_statuses (workspace_id, project_id, position)
);
CREATE TABLE IF NOT EXISTS crm_contact_relations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  related_contact_id BIGINT NOT NULL,
  relation VARCHAR(60) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_contact_relation (contact_id, related_contact_id),
  INDEX idx_crm_contact_relations (workspace_id, project_id, contact_id)
);
ALTER TABLE crm_custom_fields ADD COLUMN required TINYINT(1) NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS crm_lead_sources (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_lead_source (project_id, name),
  INDEX idx_crm_lead_sources (workspace_id, project_id, position)
);
INSERT IGNORE INTO crm_lead_sources (workspace_id, project_id, name) SELECT DISTINCT workspace_id, project_id, source FROM crm_contacts WHERE source <> '' AND merged_into_id IS NULL;
INSERT IGNORE INTO crm_lead_sources (workspace_id, project_id, name) SELECT DISTINCT workspace_id, project_id, lead_source FROM field_jobs WHERE lead_source <> '';
CREATE TABLE IF NOT EXISTS crm_workspace_settings (
  workspace_id INT NOT NULL PRIMARY KEY,
  display_name_format VARCHAR(16) NOT NULL DEFAULT 'first_last',
  cal_hours_start TINYINT NOT NULL DEFAULT 7,
  cal_hours_end TINYINT NOT NULL DEFAULT 19,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS crm_task_types (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_task_type (project_id, name),
  INDEX idx_crm_task_types (workspace_id, project_id, position)
);
ALTER TABLE crm_tasks ADD COLUMN job_id BIGINT NULL;
ALTER TABLE crm_tasks ADD COLUMN task_type_id BIGINT NULL;
ALTER TABLE crm_tasks ADD COLUMN priority ENUM('low','normal','high') NOT NULL DEFAULT 'normal';
ALTER TABLE crm_tasks ADD COLUMN parent_task_id BIGINT NULL;
ALTER TABLE crm_tasks ADD COLUMN description TEXT NULL;
ALTER TABLE crm_tasks ADD COLUMN recurrence JSON NULL;
ALTER TABLE crm_tasks ADD COLUMN reminder_at DATETIME NULL;
CREATE INDEX idx_crm_tasks_job ON crm_tasks (job_id, completed_at);
CREATE INDEX idx_crm_tasks_parent ON crm_tasks (parent_task_id);
CREATE TABLE IF NOT EXISTS crm_calendar_colors (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  kind ENUM('user','crew') NOT NULL,
  ref VARCHAR(120) NOT NULL,
  color_key VARCHAR(20) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_calendar_color (workspace_id, kind, ref)
);
CREATE TABLE IF NOT EXISTS crm_ics_tokens (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  token CHAR(32) NOT NULL,
  label VARCHAR(80) NOT NULL DEFAULT '',
  last_used_at DATETIME NULL,
  revoked_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ics_token (token),
  INDEX idx_crm_ics_tokens (workspace_id, project_id, user_id)
);
ALTER TABLE crm_appointments ADD COLUMN reminder_draft_id BIGINT NULL;
