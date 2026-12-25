-- resumable
-- Custom objects and custom dashboard widgets (GHL parity wave 2, lane 18, 2026-10-19). Additive and replay-safe:
-- CREATE TABLE IF NOT EXISTS only, no data statements, no CHARACTER SET / COLLATE (test/schema.collation.test.js).
--   crm_object_types    a record type a workspace defines (e.g. Property, Vehicle): its fields are crm_custom_fields rows with
--                       object_type = 'o<type id>', so field types, required flags and show-if rules are the existing ones
--   crm_object_records  one record of a type; the field values live in crm_custom_field_values keyed by (field, record id)
--   crm_object_links    association of a record to a contact, opportunity or company of the same project
--   crm_custom_widgets  a dashboard widget a person builds (a table of records, or a metric); shown by layout key cw_<id>
--   crm_custom_metrics  a saved calculated metric (count, sum, average, minimum, maximum over one record type)
CREATE TABLE IF NOT EXISTS crm_object_types (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  object_key VARCHAR(30) NOT NULL,
  singular VARCHAR(60) NOT NULL,
  plural VARCHAR(60) NOT NULL,
  name_label VARCHAR(60) NOT NULL DEFAULT 'Name',
  description VARCHAR(300) NOT NULL DEFAULT '',
  archived_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_object_type (project_id, object_key),
  INDEX idx_crm_object_types (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_object_records (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  type_id BIGINT NOT NULL,
  name VARCHAR(190) NOT NULL,
  archived_at DATETIME NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_crm_object_records (workspace_id, project_id, type_id, archived_at, id)
);

CREATE TABLE IF NOT EXISTS crm_object_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  record_id BIGINT NOT NULL,
  target_kind VARCHAR(12) NOT NULL,
  target_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_object_link (record_id, target_kind, target_id),
  INDEX idx_crm_object_links_target (workspace_id, project_id, target_kind, target_id)
);

CREATE TABLE IF NOT EXISTS crm_custom_widgets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  title VARCHAR(80) NOT NULL,
  kind VARCHAR(12) NOT NULL,
  config TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_crm_custom_widgets (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS crm_custom_metrics (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  config TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_custom_metric (project_id, name),
  INDEX idx_crm_custom_metrics (workspace_id, project_id)
);
