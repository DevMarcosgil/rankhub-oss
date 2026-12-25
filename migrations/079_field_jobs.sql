-- resumable
-- Field jobs (Jobs + Camera lane, phase 1, 2026-10-02). JobNimbus-style jobs that mirror the Roofing Books
-- Master List, Job Costing, Accounts Payable, Accounts Receivable and Job Log tabs. Named field_* because
-- `jobs` is the worker queue. Customers are crm_contacts. Money is cents; NULL means "not given".
CREATE TABLE IF NOT EXISTS field_jobs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_code VARCHAR(40) NOT NULL,
  book VARCHAR(16) NOT NULL DEFAULT 'roofing',
  contact_id BIGINT NULL,
  opportunity_id BIGINT NULL,
  company VARCHAR(80) NOT NULL DEFAULT '',
  status VARCHAR(20) NOT NULL DEFAULT 'Needs Bid',
  type VARCHAR(20) NOT NULL DEFAULT '',
  address VARCHAR(255) NOT NULL DEFAULT '',
  lat DECIMAL(9,6) NULL,
  lng DECIMAL(9,6) NULL,
  lead_source VARCHAR(60) NOT NULL DEFAULT '',
  sales_rep VARCHAR(80) NOT NULL DEFAULT '',
  squares DECIMAL(8,2) NULL,
  description TEXT NULL,
  price_cents BIGINT NULL,
  crew VARCHAR(120) NOT NULL DEFAULT '',
  date_received DATE NULL,
  date_sales DATE NULL,
  date_contract DATE NULL,
  date_permit_app DATE NULL,
  date_material_del DATE NULL,
  date_build_start DATE NULL,
  date_build_end DATE NULL,
  date_completed DATE NULL,
  drive_folder_id VARCHAR(80) NULL,
  revision INT NOT NULL DEFAULT 1,
  updated_by VARCHAR(12) NOT NULL DEFAULT 'app',
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_job_code (project_id, job_code),
  UNIQUE KEY uq_field_job_opp (project_id, opportunity_id),
  INDEX idx_field_jobs_status (workspace_id, project_id, status),
  INDEX idx_field_jobs_contact (contact_id)
);
CREATE TABLE IF NOT EXISTS field_job_seq (
  project_id INT NOT NULL,
  yy SMALLINT NOT NULL,
  last_n INT NOT NULL,
  PRIMARY KEY (project_id, yy)
);
CREATE TABLE IF NOT EXISTS field_bids (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  label VARCHAR(80) NOT NULL,
  description TEXT NULL,
  amount_cents BIGINT NOT NULL,
  picked TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_bids_job (job_id)
);
CREATE TABLE IF NOT EXISTS field_costs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  cost_date DATE NULL,
  revenue_cents BIGINT NULL,
  materials_cents BIGINT NULL,
  sub_labor_cents BIGINT NULL,
  employee_labor_cents BIGINT NULL,
  materials_text TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_costs_job (job_id)
);
CREATE TABLE IF NOT EXISTS field_ap (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  invoice_no VARCHAR(60) NOT NULL DEFAULT '',
  supplier VARCHAR(120) NOT NULL,
  invoice_date DATE NULL,
  amount_cents BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_ap_job (job_id)
);
CREATE TABLE IF NOT EXISTS field_ar (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  invoice_no VARCHAR(60) NOT NULL DEFAULT '',
  invoice_date DATE NULL,
  due_date DATE NULL,
  amount_cents BIGINT NOT NULL,
  paid_cents BIGINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_ar_job (job_id)
);
CREATE TABLE IF NOT EXISTS field_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NULL,
  kind VARCHAR(16) NOT NULL,
  said TEXT NOT NULL,
  photo_stage VARCHAR(16) NULL,
  photo_count INT NULL,
  photo_links TEXT NULL,
  next_action VARCHAR(255) NOT NULL DEFAULT '',
  source VARCHAR(12) NOT NULL DEFAULT 'app',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_log_job (job_id, id)
);
