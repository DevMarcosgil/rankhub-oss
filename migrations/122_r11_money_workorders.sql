-- resumable
-- 122_r11_money_workorders.sql (r11 money track, 2026-10-05). Every statement is CREATE TABLE IF NOT EXISTS, so a
-- replay after a crash is safe. MySQL 8 and MariaDB 10.11 (no JSON casts, no generated columns).
-- field_idempotency: one row per money write that carries an idempotency key (BUG-018 "Record as payment" and the
--   credit on the Insurance tab). The UNIQUE key makes a double-click or a retried POST answer with the first result
--   instead of posting twice. result_id is the A/R line the first request wrote.
-- field_crews / field_crew_members (BQ-03): a crew is a named team; a member is either a login (user_id) or an outside
--   subcontractor typed by name and company (user_id NULL until the sub gets a login). kind 'sub' marks a
--   subcontractor: a login linked to a sub member sees only the work orders of its own crews.
-- field_work_orders (BUG-043 + BQ-03): what a crew does on a job and when. status draft|sent|accepted|declined|
--   in_progress|done|canceled. No money column: a work order carries instructions and a materials note, never a price.
-- field_material_orders / field_material_order_lines (BUG-052 + BQ-29): the material order of a signed proposal as a
--   record. Lines start as the signed option's material lines; quantities are editable; status draft|ordered|delivered.
CREATE TABLE IF NOT EXISTS field_idempotency (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  idem_key VARCHAR(64) NOT NULL,
  action VARCHAR(40) NOT NULL,
  job_id BIGINT NULL,
  result_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_idempotency (workspace_id, idem_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS field_crews (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_crews_name (workspace_id, project_id, name),
  KEY idx_field_crews_scope (workspace_id, project_id, active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS field_crew_members (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  crew_id BIGINT NOT NULL,
  user_id INT NULL,
  name VARCHAR(120) NOT NULL,
  company VARCHAR(120) NOT NULL DEFAULT '',
  phone VARCHAR(40) NOT NULL DEFAULT '',
  kind VARCHAR(12) NOT NULL DEFAULT 'employee',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_field_crew_members_crew (crew_id),
  KEY idx_field_crew_members_user (workspace_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS field_work_orders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  crew_id BIGINT NULL,
  title VARCHAR(160) NOT NULL,
  instructions TEXT NULL,
  materials_note TEXT NULL,
  scheduled_start DATETIME NULL,
  scheduled_end DATETIME NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  status_note VARCHAR(255) NOT NULL DEFAULT '',
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_field_work_orders_scope (workspace_id, project_id, scheduled_start),
  KEY idx_field_work_orders_job (job_id),
  KEY idx_field_work_orders_crew (crew_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS field_material_orders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  proposal_id BIGINT NOT NULL,
  job_id BIGINT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  note VARCHAR(500) NOT NULL DEFAULT '',
  revision INT NOT NULL DEFAULT 1,
  ordered_at DATETIME NULL,
  delivered_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_material_orders_proposal (proposal_id),
  KEY idx_field_material_orders_scope (workspace_id, project_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS field_material_order_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  order_id BIGINT NOT NULL,
  position INT NOT NULL DEFAULT 0,
  supplier VARCHAR(120) NOT NULL DEFAULT '',
  name VARCHAR(255) NOT NULL,
  sku VARCHAR(80) NULL,
  qty DECIMAL(12,3) NOT NULL DEFAULT 0,
  signed_qty DECIMAL(12,3) NULL,
  unit VARCHAR(20) NOT NULL DEFAULT '',
  unit_cost_cents BIGINT NULL,
  KEY idx_field_material_order_lines_order (order_id, position)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
