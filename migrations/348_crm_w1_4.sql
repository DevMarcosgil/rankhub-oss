-- resumable
-- GoHighLevel parity W1.4 (imports, custom field rules and folders, company panel links). Additive and replay-safe: no existing row is rewritten
-- except the one backfill of crm_import_batches.kind for company imports made in W1.3.
--   crm_field_folders                 a named group of custom fields per record type, with its own show-when rule (AND / OR)
--   crm_custom_fields.folder_id       the folder a field sits in (NULL = no folder)
--   crm_custom_fields.show_rules      JSON list of {field, value} conditions; show_mode says whether all (and) or any (or) must hold
--   crm_import_batches.kind           contacts | deals | companies ; source = csv | hubspot | keap | mailchimp | salesforce
--   crm_import_batches.row_count / filename / applied_at / errors_json   what the import history page lists and the error report downloads
--   crm_panel_notes                   notes written on a company's or a custom record's side panel
--   crm_conversations.company_id / record_id   a conversation linked to a company or a custom record besides its contact
--   crm_appointments.company_id / record_id    an appointment booked from a company or a custom record
CREATE TABLE IF NOT EXISTS crm_field_folders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  object_type VARCHAR(12) NOT NULL,
  name VARCHAR(80) NOT NULL,
  show_rules JSON NULL,
  show_mode VARCHAR(3) NOT NULL DEFAULT 'and',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_field_folder (project_id, object_type, name),
  INDEX idx_crm_field_folders (workspace_id, project_id, object_type)
);

ALTER TABLE crm_custom_fields ADD COLUMN folder_id BIGINT NULL;
ALTER TABLE crm_custom_fields ADD COLUMN show_rules JSON NULL;
ALTER TABLE crm_custom_fields ADD COLUMN show_mode VARCHAR(3) NOT NULL DEFAULT 'and';

ALTER TABLE crm_import_batches ADD COLUMN kind VARCHAR(12) NOT NULL DEFAULT 'contacts';
ALTER TABLE crm_import_batches ADD COLUMN source VARCHAR(12) NOT NULL DEFAULT 'csv';
ALTER TABLE crm_import_batches ADD COLUMN row_count INT NOT NULL DEFAULT 0;
ALTER TABLE crm_import_batches ADD COLUMN filename VARCHAR(160) NOT NULL DEFAULT '';
ALTER TABLE crm_import_batches ADD COLUMN errors_json LONGTEXT NULL;
ALTER TABLE crm_import_batches ADD COLUMN applied_at DATETIME(3) NULL;
UPDATE crm_import_batches SET kind='companies' WHERE kind='contacts' AND rows_json LIKE '{"company":true%';

ALTER TABLE crm_conversations ADD COLUMN company_id BIGINT NULL;
ALTER TABLE crm_conversations ADD COLUMN record_id BIGINT NULL;
ALTER TABLE crm_conversations ADD INDEX idx_crm_conv_company (workspace_id, project_id, company_id);
ALTER TABLE crm_appointments ADD COLUMN company_id BIGINT NULL;
ALTER TABLE crm_appointments ADD COLUMN record_id BIGINT NULL;
ALTER TABLE crm_appointments ADD INDEX idx_crm_appts_company (workspace_id, project_id, company_id);

CREATE TABLE IF NOT EXISTS crm_panel_notes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  ref_id BIGINT NOT NULL,
  body TEXT NOT NULL,
  actor_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_panel_notes (workspace_id, project_id, kind, ref_id, id)
);
