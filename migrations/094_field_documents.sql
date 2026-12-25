-- resumable
-- Documents (2026-10-04): the CompanyCam "File uploads, Document folders, File access control, Documents report,
-- Document templates" rows for the Jobs lane. A document is one uploaded (or generated) file on a job, or on the
-- project when job_id is NULL. Bytes live outside the database, content-addressed by sha256 under FILE_STORAGE_DIR
-- (<workspace_id>/<project_id>/<sha256[:2]>/<sha256>); identical bytes uploaded twice share one file and the
-- original name lives only on the row. Local storage is a cache: the field_document_mirror job copies every
-- document to Google Drive (<JobID>/Documents/) and stores drive_file_id; a download serves the local copy when
-- present and otherwise fetches from Drive. access: team = any member of the workspace, owner = owner/admin only,
-- customer = team now and the customer portal later. Folders nest through parent_id; templates are markdown with
-- merge fields ({{job.code}}, {{customer.name}}, {{job.address}}, {{today}}) rendered into a stored .md/.html
-- document (template_id on the row). Every write lands in field_log (kind 'document'). Signatures themselves are
-- the e-sign lane's (migration 093, signDocument()/listSignatures() in src/field/signatures.js); this lane only
-- holds the request: a one-time public link token (/sign/<token>) for one document and one signer, with the id of
-- the signature once signDocument() has stored it.
CREATE TABLE IF NOT EXISTS field_document_folders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NULL,
  name VARCHAR(120) NOT NULL,
  parent_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_document_folders_scope (workspace_id, project_id, job_id)
);
CREATE TABLE IF NOT EXISTS field_documents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NULL,
  folder_id BIGINT NULL,
  name VARCHAR(255) NOT NULL,
  mime VARCHAR(100) NOT NULL,
  size_bytes BIGINT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  storage_key VARCHAR(255) NOT NULL,
  uploaded_by INT NULL,
  access ENUM('team','owner','customer') NOT NULL DEFAULT 'team',
  template_id BIGINT NULL,
  drive_file_id VARCHAR(128) NULL,
  drive_synced_at DATETIME(3) NULL,
  drive_error VARCHAR(255) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  INDEX idx_field_documents_job (job_id, id),
  INDEX idx_field_documents_scope (workspace_id, project_id, archived_at),
  INDEX idx_field_documents_sha (workspace_id, project_id, sha256)
);
CREATE TABLE IF NOT EXISTS field_document_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  body_markdown MEDIUMTEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  INDEX idx_field_document_templates_scope (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS field_document_sign_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  document_id BIGINT NOT NULL,
  token CHAR(32) NOT NULL,
  signer_name VARCHAR(120) NOT NULL,
  signer_email VARCHAR(191) NOT NULL DEFAULT '',
  status ENUM('pending','signed','canceled') NOT NULL DEFAULT 'pending',
  expires_at DATETIME NULL,
  signed_signature_id BIGINT NULL,
  signed_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_document_sign_requests_token (token),
  INDEX idx_field_document_sign_requests_doc (document_id, id)
);
