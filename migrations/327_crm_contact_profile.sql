-- resumable
-- Contact profile beside crm_contacts (2026-10-30, lane F, Roofr walk RX-w2-17..32): the contact type, a label or role,
-- a second email and phone with extensions, the custom contact types, and an append-only consent record per channel.
-- New tables only, so replaying is harmless: CREATE TABLE IF NOT EXISTS, no charset or collation clause (test/schema.collation.test.js).
CREATE TABLE IF NOT EXISTS crm_contact_types (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(40) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_contact_type (project_id, name),
  INDEX idx_crm_contact_types (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_contact_profile (
  contact_id BIGINT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_type VARCHAR(40) NOT NULL DEFAULT 'Customer',
  label_role VARCHAR(80) NOT NULL DEFAULT '',
  email2 VARCHAR(254) NULL,
  phone_ext VARCHAR(8) NOT NULL DEFAULT '',
  phone2 VARCHAR(40) NOT NULL DEFAULT '',
  phone2_ext VARCHAR(8) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_crm_contact_profile (workspace_id, project_id, contact_type)
);

CREATE TABLE IF NOT EXISTS crm_contact_consents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  channel VARCHAR(10) NOT NULL,
  state VARCHAR(10) NOT NULL,
  source VARCHAR(20) NOT NULL,
  author_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_contact_consents (workspace_id, contact_id, id)
);
