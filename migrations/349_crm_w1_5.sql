-- resumable
-- GoHighLevel parity W1.5 (custom field types, unique fields, file and signature fields, association labels and limits, record lists, record notes).
-- Additive and replay-safe: new columns and new tables only, no existing row is rewritten.
--   crm_custom_fields.is_unique      1 = no two records of the type may hold the same value (custom record types only)
--   crm_custom_fields.config         JSON: url_allow / url_block (domain rules), option_images (choice -> image address), accept (file extensions)
--   crm_object_types.name_unique     1 = the main field (the record name) must be unique within the type
--   crm_object_links.def_id          the association definition (label) a link was made under; NULL = an unlabelled link
--   crm_assoc_defs                   a named relationship from a record type to contacts, opportunities or companies, with its limits
--   crm_record_lists                 saved views of one record type: filters, sort, columns and a share level (private | view | edit)
--   crm_field_files                  the file or signature held by a file / signature field on one record (bytes live in FILE_STORAGE_DIR)
--   crm_panel_notes.source_note_id   the contact note a record note was shared from
ALTER TABLE crm_custom_fields ADD COLUMN is_unique TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_custom_fields ADD COLUMN config JSON NULL;
ALTER TABLE crm_object_types ADD COLUMN name_unique TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_object_links ADD COLUMN def_id BIGINT NULL;
ALTER TABLE crm_panel_notes ADD COLUMN source_note_id BIGINT NULL;

CREATE TABLE IF NOT EXISTS crm_assoc_defs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  type_id BIGINT NOT NULL,
  target_kind VARCHAR(12) NOT NULL,
  label VARCHAR(40) NOT NULL,
  reverse_label VARCHAR(40) NOT NULL DEFAULT '',
  max_per_record INT NULL,
  max_per_target INT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_assoc_def (project_id, type_id, target_kind, label),
  INDEX idx_crm_assoc_defs (workspace_id, project_id, type_id)
);

CREATE TABLE IF NOT EXISTS crm_record_lists (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  type_id BIGINT NOT NULL,
  name VARCHAR(80) NOT NULL,
  filters JSON NOT NULL,
  sort_key VARCHAR(48) NOT NULL DEFAULT 'name',
  sort_dir VARCHAR(4) NOT NULL DEFAULT 'asc',
  columns JSON NULL,
  share VARCHAR(8) NOT NULL DEFAULT 'private',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_record_list (project_id, type_id, name),
  INDEX idx_crm_record_lists (workspace_id, project_id, type_id)
);

CREATE TABLE IF NOT EXISTS crm_field_files (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  field_id BIGINT NOT NULL,
  object_type VARCHAR(12) NOT NULL,
  record_id BIGINT NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'file',
  filename VARCHAR(200) NOT NULL,
  mime VARCHAR(100) NOT NULL,
  bytes INT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  storage_key VARCHAR(160) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_field_file (field_id, record_id),
  INDEX idx_crm_field_files (workspace_id, project_id, object_type, record_id)
);
