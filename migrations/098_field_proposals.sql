-- resumable
-- Proposals + change orders (2026-10-04, Roofr lane, contracts section 7). A proposal is a crm_documents row (kind
-- proposal, its public_token serves /p/<token>, its own P- counter in crm_doc_counters) plus this row: which job, which
-- measure and template it came from, the Good / Better / Best options frozen as JSON at send time (qty, unit price,
-- totals per line), the texts the customer reads, the discount and the customer sales tax rate (tax_rate_bp, default 0,
-- purchase tax is already inside the catalog cost), the chosen option, the signature (field_signatures, migration 093)
-- and the PDFs. pdf_sha256 is the hash of the UNSIGNED PDF the signer saw and never changes after send. The signed PDF
-- has its own columns. template_name, show_qty, show_unit_price and measure_totals are frozen copies so a deleted
-- template or measure never changes a proposal. drive_file_id stays NULL until the Drive mirror covers proposal PDFs.
-- No payment columns of any kind: payments are off (spec 2026-10-03, Decisions).
CREATE TABLE IF NOT EXISTS field_proposals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  document_id BIGINT NOT NULL,
  job_id BIGINT NOT NULL,
  measure_id BIGINT NULL,
  template_id BIGINT NULL,
  template_name VARCHAR(120) NOT NULL DEFAULT '',
  options JSON NOT NULL,
  measure_totals JSON NULL,
  show_qty TINYINT(1) NOT NULL DEFAULT 1,
  show_unit_price TINYINT(1) NOT NULL DEFAULT 0,
  cover_photo_id BIGINT NULL,
  photo_ids JSON NULL,
  attach_report TINYINT(1) NOT NULL DEFAULT 1,
  intro TEXT NULL,
  terms TEXT NULL,
  warranty TEXT NULL,
  discount_cents INT NOT NULL DEFAULT 0,
  discount_pct DECIMAL(5,2) NULL,
  tax_rate_bp INT NOT NULL DEFAULT 0,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  chosen_option VARCHAR(10) NULL,
  sent_at DATETIME(3) NULL,
  viewed_at DATETIME(3) NULL,
  signed_at DATETIME(3) NULL,
  declined_at DATETIME(3) NULL,
  expires_at DATETIME NULL,
  decline_reason VARCHAR(500) NULL,
  signature_id BIGINT NULL,
  pdf_path VARCHAR(255) NULL,
  pdf_sha256 CHAR(64) NULL,
  signed_pdf_path VARCHAR(255) NULL,
  signed_pdf_sha256 CHAR(64) NULL,
  pdf_error VARCHAR(255) NULL,
  drive_file_id VARCHAR(80) NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_proposals_job (workspace_id, project_id, job_id),
  INDEX idx_field_proposals_doc (document_id)
);
-- A change order belongs to a signed proposal: a description, its own lines (qty x unit price, negative allowed for a
-- credit), the delta against the signed total, its own public token for /c/<token>, and its signature. Signing a change
-- order records the delta and writes a Job Log row. It never changes field_jobs.price_cents (Marcos adjusts the job).
CREATE TABLE IF NOT EXISTS field_change_orders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  proposal_id BIGINT NOT NULL,
  number INT NOT NULL,
  description TEXT NOT NULL,
  `lines` JSON NOT NULL,
  delta_cents INT NOT NULL DEFAULT 0,
  status ENUM('draft','sent','signed','declined') NOT NULL DEFAULT 'draft',
  public_token CHAR(32) NOT NULL,
  signature_id BIGINT NULL,
  pdf_path VARCHAR(255) NULL,
  pdf_sha256 CHAR(64) NULL,
  drive_file_id VARCHAR(80) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  sent_at DATETIME(3) NULL,
  signed_at DATETIME(3) NULL,
  UNIQUE KEY uq_field_co_token (public_token),
  INDEX idx_field_change_orders (workspace_id, project_id, proposal_id)
);
