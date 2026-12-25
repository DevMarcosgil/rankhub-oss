-- resumable
-- GoHighLevel parity W6.3 (documents and contracts, taxes). Additive and replay-safe: new tables, new columns with defaults.
-- One ADD COLUMN per statement (the runner skips a column that already exists).
-- Documents and contracts
--   crm_contract_links        the signing link a signer opens (hashed token, expiry, revoked, used) (GHL-197, D-A1-137)
--   crm_doc_settings          per project: signing defaults, signer email and text wording, who is alerted, expiry warning (GHL-198, D-A1-138, D-A1-141)
--   crm_contract_files        files attached to a contract template or a contract (bytes live in src/field/files.js storage) (D-A1-139)
--   crm_content_blocks        reusable blocks of contract text, inserted into a template as {{block:Name}} (D-A1-142)
--   crm_contract_templates    + sign_modes, expiry_days (per-template override of the project default)
--   crm_contracts             + sign_modes, expires_at, sent_at, expiry_warned_at, sign_method (draw or type), opportunity_id (the deal its {{deal.*}} tokens read)
-- Taxes
--   crm_tax_categories        a named rule a product can carry: taxable at the default rate, exempt, or its own rate (D-A6-003)
--   crm_tax_locations         the owner's own rate table by state, city or ZIP; picked by address, no outside tax service (GHL-09)
--   crm_payment_settings      + tax_inclusive (prices already include tax), auto_tax (pick the rate from the address)
--   crm_documents             + tax_inclusive, tax_location_id (the table row that set the rate)
--   crm_document_lines        + tax_bp (a line's own rate from its product's category; NULL = the document rate), tax_category_id
--   crm_products              + tax_category_id
CREATE TABLE IF NOT EXISTS crm_contract_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contract_id BIGINT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_hint VARCHAR(12) NOT NULL DEFAULT '',
  channel VARCHAR(10) NOT NULL DEFAULT 'link',
  expires_at DATETIME(3) NOT NULL,
  revoked_at DATETIME(3) NULL,
  first_viewed_at DATETIME(3) NULL,
  view_count INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_contract_link_token (token_hash),
  INDEX idx_crm_contract_links (workspace_id, project_id, contract_id)
);

CREATE TABLE IF NOT EXISTS crm_doc_settings (
  project_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  sign_modes VARCHAR(20) NOT NULL DEFAULT 'draw,type',
  expiry_days INT NOT NULL DEFAULT 14,
  expiry_warn_days INT NOT NULL DEFAULT 2,
  notify_received TINYINT NOT NULL DEFAULT 1,
  notify_signed TINYINT NOT NULL DEFAULT 1,
  alert_user_ids VARCHAR(300) NOT NULL DEFAULT '',
  email_subject VARCHAR(200) NOT NULL DEFAULT '',
  email_body TEXT NULL,
  sms_body VARCHAR(500) NOT NULL DEFAULT '',
  warn_subject VARCHAR(200) NOT NULL DEFAULT '',
  warn_body TEXT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_doc_settings (workspace_id)
);

CREATE TABLE IF NOT EXISTS crm_contract_files (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  owner_kind VARCHAR(10) NOT NULL,
  owner_id BIGINT NOT NULL,
  filename VARCHAR(200) NOT NULL,
  mime VARCHAR(100) NOT NULL,
  bytes BIGINT NOT NULL DEFAULT 0,
  sha256 CHAR(64) NOT NULL,
  storage_key VARCHAR(200) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_contract_files (workspace_id, project_id, owner_kind, owner_id)
);

CREATE TABLE IF NOT EXISTS crm_content_blocks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  body TEXT NOT NULL,
  archived_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_content_block_name (project_id, name),
  INDEX idx_crm_content_blocks (workspace_id, project_id, archived_at)
);

ALTER TABLE crm_contract_templates ADD COLUMN sign_modes VARCHAR(20) NULL;
ALTER TABLE crm_contract_templates ADD COLUMN expiry_days INT NULL;
ALTER TABLE crm_contracts ADD COLUMN sign_modes VARCHAR(20) NOT NULL DEFAULT 'draw,type';
ALTER TABLE crm_contracts ADD COLUMN expires_at DATETIME(3) NULL;
ALTER TABLE crm_contracts ADD COLUMN sent_at DATETIME(3) NULL;
ALTER TABLE crm_contracts ADD COLUMN expiry_warned_at DATETIME(3) NULL;
ALTER TABLE crm_contracts ADD COLUMN sign_method VARCHAR(10) NULL;
ALTER TABLE crm_contracts ADD COLUMN opportunity_id BIGINT NULL;

CREATE TABLE IF NOT EXISTS crm_tax_categories (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'default',
  rate_bp INT NULL,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_tax_category_name (project_id, name),
  INDEX idx_crm_tax_categories (workspace_id, project_id, archived_at)
);

CREATE TABLE IF NOT EXISTS crm_tax_locations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  country CHAR(2) NOT NULL DEFAULT 'US',
  state VARCHAR(10) NOT NULL DEFAULT '',
  county VARCHAR(80) NOT NULL DEFAULT '',
  city VARCHAR(80) NOT NULL DEFAULT '',
  zip VARCHAR(10) NOT NULL DEFAULT '',
  label VARCHAR(80) NOT NULL DEFAULT '',
  rate_bp INT NOT NULL DEFAULT 0,
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_tax_location (project_id, country, state, county, city, zip),
  INDEX idx_crm_tax_locations (workspace_id, project_id, active)
);

ALTER TABLE crm_payment_settings ADD COLUMN tax_inclusive TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_payment_settings ADD COLUMN auto_tax TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_documents ADD COLUMN tax_inclusive TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_documents ADD COLUMN tax_location_id BIGINT NULL;
ALTER TABLE crm_document_lines ADD COLUMN tax_bp INT NULL;
ALTER TABLE crm_document_lines ADD COLUMN tax_category_id BIGINT NULL;
ALTER TABLE crm_products ADD COLUMN tax_category_id BIGINT NULL;
