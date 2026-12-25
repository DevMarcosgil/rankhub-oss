-- resumable
-- Catalog + proposal templates (2026-10-04, Roofr lane stage B/C, contracts section 5).
-- field_catalog: materials, labor and other items. measure_key names the roof measurement that drives the quantity
-- (one of the measure totals keys, or each). coverage = units of that measurement ONE unit of the item covers.
-- cost_cents NULL means no cost yet: nothing is invented, the seed leaves every cost empty, and a supplier price list
-- or Marcos fills it. Every change to an item is written to field_catalog_log.
-- field_templates: Good/Better/Best proposal templates. field_template_items lists catalog items per option,
-- field_template_options holds each option's label and margin or markup in basis points (rate_bp NULL = not set).
-- The option column is a reserved word in MySQL and MariaDB, so every query writes it in backticks.
-- Store modules: src/field/catalog.js, src/field/templates.js.
CREATE TABLE IF NOT EXISTS field_catalog (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  type ENUM('material','labor','other') NOT NULL DEFAULT 'material',
  measure_key VARCHAR(20) NOT NULL DEFAULT 'each',
  coverage DECIMAL(12,4) NOT NULL DEFAULT 1,
  unit VARCHAR(12) NOT NULL DEFAULT 'each',
  cost_cents INT NULL,
  waste_pct DECIMAL(5,2) NOT NULL DEFAULT 0,
  tax_pct DECIMAL(5,2) NOT NULL DEFAULT 0,
  supplier VARCHAR(80) NULL,
  sku VARCHAR(60) NULL,
  pitch_band ENUM('any','low','medium','steep') NOT NULL DEFAULT 'any',
  active TINYINT(1) NOT NULL DEFAULT 1,
  notes TEXT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_catalog_name (project_id, name),
  INDEX idx_field_catalog_scope (workspace_id, project_id, active, type)
);
CREATE TABLE IF NOT EXISTS field_catalog_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  field_name VARCHAR(20) NOT NULL,
  old_value VARCHAR(255) NULL,
  new_value VARCHAR(255) NULL,
  changed_by INT NULL,
  changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_catalog_log_item (workspace_id, project_id, item_id, id)
);
CREATE TABLE IF NOT EXISTS field_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  roof_kind ENUM('shingle','flat','metal','repair') NOT NULL DEFAULT 'shingle',
  intro TEXT NULL,
  terms TEXT NULL,
  warranty TEXT NULL,
  cover_photo_id BIGINT NULL,
  show_qty TINYINT(1) NOT NULL DEFAULT 0,
  show_unit_price TINYINT(1) NOT NULL DEFAULT 0,
  min_margin_bp INT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_templates_scope (workspace_id, project_id, active)
);
CREATE TABLE IF NOT EXISTS field_template_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  template_id BIGINT NOT NULL,
  `option` ENUM('good','better','best') NOT NULL,
  catalog_id BIGINT NOT NULL,
  qty_override DECIMAL(12,3) NULL,
  sort INT NOT NULL DEFAULT 0,
  INDEX idx_field_template_items_tpl (template_id, `option`, sort),
  INDEX idx_field_template_items_catalog (catalog_id)
);
CREATE TABLE IF NOT EXISTS field_template_options (
  template_id BIGINT NOT NULL,
  `option` ENUM('good','better','best') NOT NULL,
  label VARCHAR(60) NOT NULL,
  pricing ENUM('margin','markup') NOT NULL DEFAULT 'margin',
  rate_bp INT NULL,
  description TEXT NULL,
  PRIMARY KEY (template_id, `option`)
);
