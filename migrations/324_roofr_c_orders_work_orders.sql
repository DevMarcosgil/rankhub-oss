-- resumable
-- Roofr lane C (2026-10-30): material orders from any proposal option (RF-09) and work orders sent to a crew lead (RF-10).
-- Additive and replay-safe: one ADD COLUMN per statement (the runner skips a column that already exists), CREATE TABLE IF
-- NOT EXISTS, CREATE INDEX (skipped when it exists), and one guarded DROP INDEX through a prepared statement. No MODIFY
-- COLUMN, no column dropped, nothing rewritten. MySQL 8 and MariaDB 10.11.
--
-- field_material_orders (RF-09)
--   option_key          the proposal option the order was made from (good | better | best); NULL on older orders.
--   source_hash         SHA-256 of the option's material lines (name, qty, unit) when the order was made. The page shows
--                       "stale" when the option's lines hash differently now (the proposal changed after the order).
--   source_status       the proposal's status when the order was made (draft, sent, signed...). Not signed = made from an
--                       unwon proposal, which the user acknowledged.
--   po_number           the PO number printed on the order; defaults to the job address, editable.
--   delivery_mode       office | branch | job_site | custom (where the supplier delivers, or branch pickup).
--   delivery_address    the delivery address as resolved for the chosen mode ('' = not set).
--   contact_user_id     the login who manages the supplier conversation (point of contact).
--   contact_method      phone | email | text.
--   delivery_date       the day the materials are wanted.
--   delivery_window     the time window typed by the user (e.g. "7-9 am"), free text.
--   notes_to_supplier   delivery notes or anything the supplier should know.
--   show_costs          1 = unit cost and totals print on the order; 0 (default) = a customer-safe order without costs.
--   The unique key on proposal_id goes: a proposal can now have one order per option (and more than one over time).
--   The plain index keeps the lookup by proposal fast. Older rows are untouched.
-- field_work_orders (RF-10)
--   crew_lead_contact_id  the crm_contacts row (tagged "crew") the work order is sent to.
--   show_customer / show_costs / create_event / request_approval   the option toggles (1 = on).
--   translate_to          'es' = make the Spanish copy when the work order is sent; NULL = English only.
--   sent_at               when it was sent to the crew lead.
--   share_hash / share_hint / share_made_at   the crew lead's public link: only the SHA-256 of the token is stored.
--   approval_response / approval_note / approval_at   what the crew lead answered from the public link.
--   photo_ids / report_ids   JSON lists of field_photos ids and field_measures ids attached to the work order.
--   source_proposal_ids / source_order_ids   JSON lists of the proposals and material orders items were pulled from.
--   total_cents           the sum of the item totals (integer cents).
-- field_work_order_items   the items grid: type labor | material | other, name, details, unit, unit cost, quantity, total.
-- field_wo_instruction_templates   reusable instruction texts inserted into the instructions editor.
ALTER TABLE field_material_orders ADD COLUMN option_key VARCHAR(12) NULL;
ALTER TABLE field_material_orders ADD COLUMN source_hash CHAR(64) NULL;
ALTER TABLE field_material_orders ADD COLUMN source_status VARCHAR(20) NULL;
ALTER TABLE field_material_orders ADD COLUMN po_number VARCHAR(120) NULL;
ALTER TABLE field_material_orders ADD COLUMN delivery_mode VARCHAR(12) NOT NULL DEFAULT 'job_site';
ALTER TABLE field_material_orders ADD COLUMN delivery_address VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE field_material_orders ADD COLUMN contact_user_id INT NULL;
ALTER TABLE field_material_orders ADD COLUMN contact_method VARCHAR(8) NOT NULL DEFAULT 'phone';
ALTER TABLE field_material_orders ADD COLUMN delivery_date DATE NULL;
ALTER TABLE field_material_orders ADD COLUMN delivery_window VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE field_material_orders ADD COLUMN notes_to_supplier TEXT NULL;
ALTER TABLE field_material_orders ADD COLUMN show_costs TINYINT(1) NOT NULL DEFAULT 0;
CREATE INDEX idx_field_material_orders_proposal ON field_material_orders (proposal_id);
SET @rh_sql = IF((SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'field_material_orders' AND INDEX_NAME = 'uq_field_material_orders_proposal') > 0, 'ALTER TABLE field_material_orders DROP INDEX uq_field_material_orders_proposal', 'SELECT 1');
PREPARE rh_stmt FROM @rh_sql;
EXECUTE rh_stmt;
DEALLOCATE PREPARE rh_stmt;
ALTER TABLE field_work_orders ADD COLUMN crew_lead_contact_id BIGINT NULL;
ALTER TABLE field_work_orders ADD COLUMN show_customer TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE field_work_orders ADD COLUMN show_costs TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE field_work_orders ADD COLUMN create_event TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE field_work_orders ADD COLUMN request_approval TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE field_work_orders ADD COLUMN translate_to CHAR(2) NULL;
ALTER TABLE field_work_orders ADD COLUMN sent_at DATETIME NULL;
ALTER TABLE field_work_orders ADD COLUMN share_hash CHAR(64) NULL;
ALTER TABLE field_work_orders ADD COLUMN share_hint VARCHAR(6) NULL;
ALTER TABLE field_work_orders ADD COLUMN share_made_at DATETIME NULL;
ALTER TABLE field_work_orders ADD COLUMN approval_response VARCHAR(10) NULL;
ALTER TABLE field_work_orders ADD COLUMN approval_note VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE field_work_orders ADD COLUMN approval_at DATETIME NULL;
ALTER TABLE field_work_orders ADD COLUMN photo_ids TEXT NULL;
ALTER TABLE field_work_orders ADD COLUMN report_ids TEXT NULL;
ALTER TABLE field_work_orders ADD COLUMN source_proposal_ids TEXT NULL;
ALTER TABLE field_work_orders ADD COLUMN source_order_ids TEXT NULL;
ALTER TABLE field_work_orders ADD COLUMN total_cents BIGINT NOT NULL DEFAULT 0;
CREATE INDEX idx_field_work_orders_share ON field_work_orders (share_hash);
CREATE TABLE IF NOT EXISTS field_work_order_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  work_order_id BIGINT NOT NULL,
  position INT NOT NULL DEFAULT 0,
  type VARCHAR(10) NOT NULL DEFAULT 'labor',
  name VARCHAR(255) NOT NULL,
  details VARCHAR(500) NOT NULL DEFAULT '',
  unit VARCHAR(20) NOT NULL DEFAULT '',
  unit_cost_cents BIGINT NULL,
  qty DECIMAL(12,3) NOT NULL DEFAULT 1,
  total_cents BIGINT NOT NULL DEFAULT 0,
  catalog_id BIGINT NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'manual',
  source_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_field_wo_items_wo (work_order_id, position),
  KEY idx_field_wo_items_scope (workspace_id, project_id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS field_wo_instruction_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  body TEXT NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_wo_instruction_templates (project_id, name),
  KEY idx_field_wo_instruction_templates_scope (workspace_id, project_id, active)
) ENGINE=InnoDB;
