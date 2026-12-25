-- Migration 727: RankHub Flows Wave 5 (n8n Data Tables, Project Variables, and Hosted Form Triggers)
-- MariaDB 10.6+/12 compatible: bare ENGINE=InnoDB;, no DEFAULT CHARSET/COLLATE, no DROP statements.

CREATE TABLE IF NOT EXISTS va_flow_data_tables (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  table_key VARCHAR(120) NOT NULL,
  display_name VARCHAR(180) NOT NULL,
  schema_json LONGTEXT NOT NULL,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_flow_data_table_key (workspace_id, project_id, table_key),
  KEY idx_flow_data_tables_scope (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_data_rows (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  table_id BIGINT NOT NULL,
  row_key VARCHAR(180) NULL,
  row_json LONGTEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_flow_data_row_key (table_id, row_key),
  KEY idx_flow_data_rows_scope (workspace_id, project_id, table_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_variables (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  var_key VARCHAR(120) NOT NULL,
  var_value TEXT NOT NULL,
  description VARCHAR(255) NULL,
  updated_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_flow_var_key (workspace_id, project_id, var_key),
  KEY idx_flow_vars_scope (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_forms (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  form_slug VARCHAR(120) NOT NULL,
  title VARCHAR(180) NOT NULL,
  description TEXT NULL,
  fields_json LONGTEXT NOT NULL,
  submit_label VARCHAR(80) NOT NULL DEFAULT 'Submit',
  success_message VARCHAR(255) NOT NULL DEFAULT 'Thank you — your submission was received.',
  status VARCHAR(32) NOT NULL DEFAULT 'draft',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_flow_form_slug (workspace_id, project_id, form_slug),
  KEY idx_flow_forms_workflow (workspace_id, project_id, workflow_id)
) ENGINE=InnoDB;
