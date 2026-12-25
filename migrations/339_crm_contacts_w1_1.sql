-- resumable
-- GoHighLevel parity W1.1 (contacts list, contact detail, tags). Additive and replay-safe: no existing row is rewritten.
--   crm_contacts.birthday      the contact's date of birth (the Birthday Reminder trigger reads it too); NULL = not set
--   crm_contacts.owner_id      the contact's own owner, independent of a deal's owner; NULL = nobody
--   crm_contact_photos         one small profile picture per contact (PNG, JPEG, WebP or GIF, 200 KB at most)
--   crm_contact_config         saved choices: user_id 0 = the whole project (searchable fields, duplicate rules, add-form fields,
--                              detail layout, auto-save), a real user id = that person's list columns, rows per page, sort
--   crm_dup_rejects            a pair of contacts someone marked "not a duplicate" (lo_id < hi_id)
--   crm_tags                   a tag made on purpose, with a category and a description, whether or not any contact has it yet
ALTER TABLE crm_contacts ADD COLUMN birthday DATE NULL;
ALTER TABLE crm_contacts ADD COLUMN owner_id INT NULL;
ALTER TABLE crm_contacts ADD INDEX idx_crm_contacts_owner (workspace_id, project_id, owner_id);

CREATE TABLE IF NOT EXISTS crm_contact_photos (
  contact_id BIGINT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  mime VARCHAR(20) NOT NULL,
  bytes MEDIUMBLOB NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_crm_contact_photos (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_contact_config (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL DEFAULT 0,
  k VARCHAR(40) NOT NULL,
  v TEXT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, user_id, k)
);

CREATE TABLE IF NOT EXISTS crm_dup_rejects (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  lo_id BIGINT NOT NULL,
  hi_id BIGINT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_dup_reject (project_id, lo_id, hi_id),
  INDEX idx_crm_dup_rejects (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_tags (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  tag VARCHAR(50) NOT NULL,
  category VARCHAR(40) NOT NULL DEFAULT '',
  description VARCHAR(255) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_tag (project_id, tag),
  INDEX idx_crm_tags (workspace_id, project_id, category)
);
