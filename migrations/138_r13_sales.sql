-- resumable
-- 138_r13_sales.sql (round 13, track 5: Roofr sales and estimating; 2026-10-06). Additive only: CREATE TABLE IF NOT
-- EXISTS and one ADD COLUMN per statement (the runner skips a column that already exists), so a replay is safe.
-- MySQL 8 and MariaDB 10.11. Every new table is workspace + project scoped.
-- Roofr #38 field_order_templates: a material order saved as a template. items JSON = [{ name, sku, supplier, unit,
--   unit_cost_cents, catalog_id, per_sq (units per square of roof before waste, 6 dp) | fixed qty }]; base_squares and
--   waste_pct are what the order was built for. Starting an order from a template scales each per_sq line to the job's
--   measured squares with the stored waste and rounds up to whole units (src/field/order.js scaleTemplate).
-- field_material_orders.template_id: the template an order record was started from (NULL = from the signed option).
-- Roofr #39 field_supplier_defaults: the default supplier per project (category '') and per catalog category; used when
--   an order line has no supplier of its own.
-- Roofr #47 field_catalog.category (free text, e.g. "Shingles"), field_tax_rates (named purchase tax rates per project)
--   and field_item_tax_rates (which named rates apply to an item). A proposal line freezes each rate's name and
--   basis points at pricing time, so a later catalog edit never changes a sent or signed total.
-- Roofr #33 field_proposals.view_count / first_viewed_at / last_viewed_at: opens of the /p link by the customer (staff
--   previews of their own workspace's proposal are not counted). Nothing is sent to anyone.
-- Roofr #46 field_proposal_attachments.document_id: the File Manager document an attachment was copied from.
-- CC #85 field_proposal_ai_runs: one row per AI proposal draft run (POST Run only): model, tokens, cost, QA result.
-- Roofr #22 field_measures.image_scale: an uploaded plan or aerial measured by hand with a two-point scale
--   ({ storage_key, sha256, mime, width, height, p1, p2, ref_ft, ft_per_px }); the report says "self-measured, scaled image".
CREATE TABLE IF NOT EXISTS field_order_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  base_squares DECIMAL(10,2) NOT NULL DEFAULT 0,
  waste_pct DECIMAL(5,2) NOT NULL DEFAULT 0,
  items JSON NOT NULL,
  source_proposal_id BIGINT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_order_templates_name (project_id, name),
  KEY idx_field_order_templates_scope (workspace_id, project_id, active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE field_material_orders ADD COLUMN template_id BIGINT NULL;
CREATE TABLE IF NOT EXISTS field_supplier_defaults (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  category VARCHAR(40) NOT NULL DEFAULT '',
  supplier VARCHAR(80) NOT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_supplier_defaults (project_id, category),
  KEY idx_field_supplier_defaults_scope (workspace_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE field_catalog ADD COLUMN category VARCHAR(40) NULL;
CREATE TABLE IF NOT EXISTS field_tax_rates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  rate_bp INT NOT NULL DEFAULT 0,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_tax_rates_name (project_id, name),
  KEY idx_field_tax_rates_scope (workspace_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_item_tax_rates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  tax_rate_id BIGINT NOT NULL,
  UNIQUE KEY uq_field_item_tax_rates (item_id, tax_rate_id),
  KEY idx_field_item_tax_rates_scope (workspace_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE field_proposals ADD COLUMN view_count INT NOT NULL DEFAULT 0;
ALTER TABLE field_proposals ADD COLUMN first_viewed_at DATETIME(3) NULL;
ALTER TABLE field_proposals ADD COLUMN last_viewed_at DATETIME(3) NULL;
ALTER TABLE field_proposal_attachments ADD COLUMN document_id BIGINT NULL;
CREATE TABLE IF NOT EXISTS field_proposal_ai_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  proposal_id BIGINT NULL,
  measure_id BIGINT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'running',
  model VARCHAR(80) NULL,
  input_tokens INT NULL,
  output_tokens INT NULL,
  cost_usd DECIMAL(12,6) NULL,
  estimate_usd DECIMAL(12,6) NULL,
  qa JSON NULL,
  error VARCHAR(255) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_field_proposal_ai_runs_scope (workspace_id, project_id, job_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE field_measures ADD COLUMN image_scale JSON NULL;
