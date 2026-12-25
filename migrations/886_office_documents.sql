-- resumable
-- Office v1 (2026-12-18): the document library + templates behind the Office home (Classic
-- /office/documents + the Docs editor, ROS /ros/office). One row per written document or template:
-- the body is the same safe rich/markdown subset the proposal text pages use (parsed and rebuilt by
-- src/field/rich-text.js — never raw HTML), so an office document renders on screen and in print/PDF
-- through the one proven renderer. is_template separates the template shelf from the library;
-- template_id records which template a document was started from. job_id / contact_id link the
-- document to a field job / CRM contact of the SAME project (validated in src/office/documents.js).
-- Soft delete only (archived_at), like field_documents. Signing is NOT here: proposals and CRM
-- contracts already own their signing flows; an Office envelope flow is v2.
CREATE TABLE IF NOT EXISTS office_documents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  title VARCHAR(191) NOT NULL DEFAULT 'Untitled document',
  content MEDIUMTEXT NULL,
  is_template TINYINT(1) NOT NULL DEFAULT 0,
  template_id BIGINT NULL,
  job_id BIGINT NULL,
  contact_id BIGINT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  created_by INT NULL,
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  INDEX idx_office_documents_scope (workspace_id, project_id, archived_at, is_template, updated_at),
  INDEX idx_office_documents_job (workspace_id, project_id, job_id),
  INDEX idx_office_documents_contact (workspace_id, project_id, contact_id)
) ENGINE=InnoDB;
