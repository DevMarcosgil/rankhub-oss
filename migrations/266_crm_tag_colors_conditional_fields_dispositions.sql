-- Lane 3 GHL parity (2026-10-19): color-coded tags (GHL-112), conditional custom fields (GHL-108), custom call
-- dispositions + a manual call log (GHL-372). Every row carries workspace_id + project_id.
CREATE TABLE IF NOT EXISTS crm_tag_colors (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  tag VARCHAR(50) NOT NULL,
  color VARCHAR(12) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (project_id, tag),
  INDEX idx_crm_tag_colors_ws (workspace_id, project_id)
);

-- A field with show_if_field set is shown only when the field with that key (same record type) holds show_if_value.
ALTER TABLE crm_custom_fields ADD COLUMN show_if_field VARCHAR(40) NULL, ADD COLUMN show_if_value VARCHAR(500) NULL;

CREATE TABLE IF NOT EXISTS crm_call_dispositions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  label VARCHAR(60) NOT NULL,
  color VARCHAR(12) NOT NULL DEFAULT 'gray',
  position INT NOT NULL DEFAULT 0,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_call_disposition (project_id, label),
  INDEX idx_crm_call_dispositions (workspace_id, project_id, position)
);

-- Manual call log: nothing is dialled. direction: outbound | inbound.
CREATE TABLE IF NOT EXISTS crm_call_logs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  opportunity_id BIGINT NULL,
  disposition_id BIGINT NULL,
  direction VARCHAR(10) NOT NULL DEFAULT 'outbound',
  duration_sec INT NOT NULL DEFAULT 0,
  note VARCHAR(1000) NOT NULL DEFAULT '',
  called_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  logged_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_call_logs (workspace_id, project_id, called_at),
  INDEX idx_crm_call_logs_contact (workspace_id, contact_id),
  INDEX idx_crm_call_logs_disp (workspace_id, project_id, disposition_id)
);
