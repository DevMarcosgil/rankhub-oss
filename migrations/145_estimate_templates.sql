-- 145_estimate_templates.sql: estimate templates, structured scope and the spec library (2026-10-07, Marcos: "rework
-- and fix the rankhub templates"). Spec: docs/superpowers/specs/2026-10-07-estimate-templates-design.md.
-- resumable
-- crm_documents gains the sections our Drive bids carry: scope (JSON array of { heading, text, source }), exclusions,
-- payment_schedule, spec_refs (JSON array of crm_spec_sheets.sku_key), template_id (the template it started from) and
-- notepad (Marcos 10/07: a free text box on the editor, internal, never printed).
-- crm_estimate_templates is the library: one row per reusable estimate (texts + lines as JSON). A document copies a
-- template; it never points back at it for its lines, so editing lines never changes the template.
-- crm_spec_sheets is the manufacturer spec library (workspace_id NULL = shared seed from data/spec-sheets.json).
-- JSON is stored as TEXT: MariaDB keeps JSON as LONGTEXT and the collation migration (142) must never touch these.
-- No character-set or collation clause on purpose (142 rule): the tables inherit the database default on every engine.
ALTER TABLE crm_documents ADD COLUMN scope TEXT NULL;
ALTER TABLE crm_documents ADD COLUMN exclusions TEXT NULL;
ALTER TABLE crm_documents ADD COLUMN payment_schedule TEXT NULL;
ALTER TABLE crm_documents ADD COLUMN spec_refs TEXT NULL;
ALTER TABLE crm_documents ADD COLUMN template_id BIGINT NULL;
ALTER TABLE crm_documents ADD COLUMN notepad TEXT NULL;
ALTER TABLE crm_products ADD COLUMN scope_text VARCHAR(1000) NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS crm_estimate_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  category VARCHAR(40) NOT NULL DEFAULT 'other',
  kind VARCHAR(10) NOT NULL DEFAULT 'both',
  title_pattern VARCHAR(160) NOT NULL DEFAULT '',
  overview TEXT NULL,
  scope TEXT NULL,
  `lines` TEXT NULL,
  terms TEXT NULL,
  exclusions TEXT NULL,
  payment_schedule TEXT NULL,
  spec_refs TEXT NULL,
  tags VARCHAR(255) NOT NULL DEFAULT '',
  pinned TINYINT(1) NOT NULL DEFAULT 0,
  position INT NOT NULL DEFAULT 0,
  use_count INT NOT NULL DEFAULT 0,
  last_used_at DATETIME(3) NULL,
  source_document_id BIGINT NULL,
  starter_key VARCHAR(60) NULL,
  archived_at DATETIME(3) NULL,
  created_by INT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_estimate_templates_name (project_id, name),
  INDEX idx_crm_estimate_templates_scope (workspace_id, project_id, archived_at, category, pinned, use_count)
);
CREATE TABLE IF NOT EXISTS crm_spec_sheets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NULL,
  project_id INT NULL,
  sku_key VARCHAR(120) NOT NULL,
  name VARCHAR(160) NOT NULL,
  manufacturer VARCHAR(80) NOT NULL DEFAULT '',
  category VARCHAR(40) NOT NULL DEFAULT 'accessory',
  unit VARCHAR(12) NOT NULL DEFAULT 'ea',
  size VARCHAR(80) NOT NULL DEFAULT '',
  spec_line VARCHAR(500) NOT NULL DEFAULT '',
  install_notes VARCHAR(1000) NOT NULL DEFAULT '',
  warranty_hint VARCHAR(300) NOT NULL DEFAULT '',
  url VARCHAR(500) NOT NULL DEFAULT '',
  source_file VARCHAR(200) NOT NULL DEFAULT '',
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_spec_sheets_key (sku_key),
  INDEX idx_crm_spec_sheets_find (active, manufacturer, category, name)
);
