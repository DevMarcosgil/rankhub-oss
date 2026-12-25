-- GHL lane batch B1 (2026-10-02): companies, custom fields + values, custom values (merge fields), smart lists,
-- lost reasons, contact merge. Every row carries workspace_id + project_id. MariaDB 10.11 compatible: no generated
-- columns, no CASE/IN in DDL, no functional indexes.
CREATE TABLE IF NOT EXISTS crm_companies (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(160) NOT NULL,
  domain VARCHAR(190) NOT NULL DEFAULT '',
  phone VARCHAR(40) NOT NULL DEFAULT '',
  address VARCHAR(300) NOT NULL DEFAULT '',
  archived_at DATETIME NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_company_name (project_id, name),
  INDEX idx_crm_companies (workspace_id, project_id, id)
);

ALTER TABLE crm_contacts ADD COLUMN company_id BIGINT NULL, ADD COLUMN merged_into_id BIGINT NULL;
CREATE INDEX idx_crm_contacts_company ON crm_contacts (workspace_id, company_id);

-- object: contact | opportunity | company. type: text | textarea | number | date | select | checkbox | url | email
CREATE TABLE IF NOT EXISTS crm_custom_fields (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  object_type VARCHAR(12) NOT NULL,
  field_key VARCHAR(40) NOT NULL,
  label VARCHAR(120) NOT NULL,
  field_type VARCHAR(12) NOT NULL,
  options JSON NULL,
  position INT NOT NULL DEFAULT 0,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_custom_field (project_id, object_type, field_key),
  INDEX idx_crm_custom_fields (workspace_id, project_id, object_type, position)
);

CREATE TABLE IF NOT EXISTS crm_custom_field_values (
  field_id BIGINT NOT NULL,
  record_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  value_text TEXT NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (field_id, record_id),
  INDEX idx_crm_cfv_record (workspace_id, project_id, record_id)
);

-- Project-wide merge fields such as {{custom.office_phone}} used by templates and workflows.
CREATE TABLE IF NOT EXISTS crm_custom_values (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  value_key VARCHAR(40) NOT NULL,
  label VARCHAR(120) NOT NULL,
  value_text TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_custom_value (project_id, value_key),
  INDEX idx_crm_custom_values (workspace_id, project_id)
);

-- Saved contact filters ("smart lists"). filters is validated JSON produced by src/crm/depth.js.
CREATE TABLE IF NOT EXISTS crm_smart_lists (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  filters JSON NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_smart_lists (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS crm_lost_reasons (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_lost_reason (project_id, name)
);
ALTER TABLE crm_opportunities ADD COLUMN lost_reason_id BIGINT NULL;
