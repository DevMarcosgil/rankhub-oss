-- resumable
-- PDF Signer (Roofr L6: RX-w3-42, 43, 44; 2026-11-23). Additive. Nothing is seeded.
--
-- field_pdf_sign_templates  a reusable signing template built from a PDF already in Documents (the file manager):
--                           its fields JSON = [{ type, page, x, y, w, h, key, label }] in PDF points from the page's
--                           bottom-left. type: signature | initials | date_signed | checkbox | merge (merge = a job
--                           field filled when the template is used on a job, key from documents.js MERGE_FIELDS).
-- field_pdf_sign_layouts    the signer fields of one prepared job document (a copy of the template's PDF with the job
--                           fields already printed). When that document is signed, a signed copy is stamped from it.
-- Signing itself stays the existing flow (field_document_sign_requests, migration 094): nothing is emailed or texted.
CREATE TABLE IF NOT EXISTS field_pdf_sign_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  source_document_id BIGINT NOT NULL,
  page_count INT NOT NULL DEFAULT 1,
  fields TEXT NOT NULL,
  archived_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_pdf_sign_templates (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS field_pdf_sign_layouts (
  document_id BIGINT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  template_id BIGINT NOT NULL,
  fields TEXT NOT NULL,
  signed_document_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
