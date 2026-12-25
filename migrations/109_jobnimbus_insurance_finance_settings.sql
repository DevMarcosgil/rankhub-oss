-- resumable
-- JobNimbus parity batch 6 (MARCO66, 2026-10-04): insurance claims on jobs, document money (estimate void, credit
-- memos, payment reversal and move, named tax rates, display-only financing), and workspace settings (locations,
-- branding, time zones, feature toggles, multi-workspace membership). Money is integer cents; rates are basis
-- points. Plain ADD COLUMN (MySQL 8 refuses IF NOT EXISTS on columns); the runner treats a duplicate column or
-- index as already applied, so this file is safe to replay. No payment provider: nothing here charges anyone.

-- ---- A. Insurance (JN-287, JN-290) ----
-- One claim record per job. claim_status: filed | inspected | approved | denied | supplement | paid | closed.
-- depreciation_received_cents is the recoverable depreciation the carrier has released so far (the A/R import's
-- "Final Payment / Depreciation" column lands here).
CREATE TABLE IF NOT EXISTS field_job_insurance (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  carrier VARCHAR(120) NOT NULL DEFAULT '',
  policy_number VARCHAR(60) NOT NULL DEFAULT '',
  claim_number VARCHAR(60) NOT NULL DEFAULT '',
  date_of_loss DATE NULL,
  loss_type VARCHAR(20) NOT NULL DEFAULT '',
  adjuster_name VARCHAR(120) NOT NULL DEFAULT '',
  adjuster_phone VARCHAR(40) NOT NULL DEFAULT '',
  adjuster_email VARCHAR(254) NOT NULL DEFAULT '',
  adjuster_contact_id BIGINT NULL,
  deductible_cents BIGINT NULL,
  acv_cents BIGINT NULL,
  rcv_cents BIGINT NULL,
  depreciation_cents BIGINT NULL,
  recoverable_depreciation_cents BIGINT NULL,
  depreciation_received_cents BIGINT NULL,
  supplement_cents BIGINT NULL,
  supplement_status VARCHAR(12) NOT NULL DEFAULT 'none',
  claim_status VARCHAR(12) NOT NULL DEFAULT 'filed',
  notes TEXT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_job_insurance_job (job_id),
  INDEX idx_field_job_insurance_ws (workspace_id, project_id, claim_status)
);

-- Jobs settings as key/value rows (feature toggles, branding, default time zone). Its own table: batches 105-107
-- own crm_workspace_settings as one typed row per workspace, which this batch never creates or alters.
CREATE TABLE IF NOT EXISTS field_workspace_kv (
  workspace_id INT NOT NULL,
  k VARCHAR(80) NOT NULL,
  v TEXT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, k)
);

-- ---- B. Documents money (JN-076, JN-090, JN-105, JN-108, JN-109, JN-122, JN-277) ----
-- crm_documents.kind gains `credit` (a credit memo: numbered CR-0001, lines like an invoice). A credit's paid_cents
-- is the amount applied so far; an invoice's credited_cents is the credit applied to it, so its balance is
-- total - paid - credited. Estimates gain status `void` (same rule as invoices: nothing depends on it).
ALTER TABLE crm_documents ADD COLUMN credited_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE crm_documents ADD COLUMN tax_rate_id BIGINT NULL;
ALTER TABLE crm_payment_settings ADD COLUMN credit_prefix VARCHAR(10) NOT NULL DEFAULT 'CR-';

CREATE TABLE IF NOT EXISTS crm_credit_applications (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  credit_id BIGINT NOT NULL,
  invoice_id BIGINT NOT NULL,
  amount_cents BIGINT NOT NULL,
  applied_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_credit_apps_credit (workspace_id, credit_id),
  INDEX idx_crm_credit_apps_invoice (workspace_id, invoice_id)
);

-- A reversal is a new row with a negative amount and reversal_of = the original; the original gets reversed_at.
-- Nothing is ever deleted. Moving a payment to another invoice is a reversal here plus a new row there.
ALTER TABLE crm_manual_payments ADD COLUMN reversal_of BIGINT NULL;
ALTER TABLE crm_manual_payments ADD COLUMN reversed_at DATETIME NULL;

-- Named tax rates (e.g. "KY sales tax 6%", "Exempt 0%"). The default one also sets crm_payment_settings.tax_rate_bp.
CREATE TABLE IF NOT EXISTS crm_tax_rates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  rate_bp INT NOT NULL DEFAULT 0,
  is_default TINYINT NOT NULL DEFAULT 0,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_tax_rate_name (project_id, name),
  INDEX idx_crm_tax_rates (workspace_id, project_id, archived_at)
);

-- Display-only financing terms typed by the business ("as low as $X/mo" on a shared estimate). No lender call.
CREATE TABLE IF NOT EXISTS crm_financing_options (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  label VARCHAR(80) NOT NULL,
  apr_bp INT NOT NULL DEFAULT 0,
  months INT NOT NULL,
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_financing (workspace_id, project_id, active)
);

-- ---- C. Settings (JN-030, JN-220, JN-259, JN-261, JN-262, JN-263, JN-266, JN-269, JN-270, JN-271) ----
-- Locations (offices / branches) of a workspace. Jobs and contacts may name one; the Job Board filters by it.
CREATE TABLE IF NOT EXISTS workspace_locations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  address VARCHAR(255) NOT NULL DEFAULT '',
  phone VARCHAR(40) NOT NULL DEFAULT '',
  timezone VARCHAR(64) NOT NULL DEFAULT 'America/New_York',
  active TINYINT NOT NULL DEFAULT 1,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_workspace_location_name (workspace_id, name),
  INDEX idx_workspace_locations (workspace_id, active)
);
ALTER TABLE field_jobs ADD COLUMN location_id BIGINT NULL;
ALTER TABLE crm_contacts ADD COLUMN location_id BIGINT NULL;

-- Time zone: the workspace's own column from migration 110 (workspaces.timezone, used by fmtLocal everywhere).
-- No per-user override column: nothing renders a per-user zone (decided at the 110 merge, 2026-10-04).

-- Workspace membership for the top-bar switcher. users.workspace_id stays the active workspace (sessions are bound
-- to it); a switch moves it to another workspace the user is a member of. Every current user is a member of their
-- own workspace with their current role. Permissions (096/#83) stay per workspace: team.permissionsFor reads the
-- user's role and field_user_roles row in the ACTIVE workspace only, so a switch never carries a role across.
CREATE TABLE IF NOT EXISTS workspace_members (
  user_id INT NOT NULL,
  workspace_id INT NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'member',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, workspace_id),
  INDEX idx_workspace_members_ws (workspace_id)
);
INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) SELECT id, workspace_id, role FROM users;
