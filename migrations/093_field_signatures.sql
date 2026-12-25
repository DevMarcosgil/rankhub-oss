-- resumable
-- Signatures (2026-10-04, Roofr lane): one table for every signature captured in the Field app — proposals (098),
-- change orders, work orders and the documents lane's Fill & Sign (094). A row stores the drawn signature PNG, who
-- signed (typed name, optional email), where from (IP, user agent), when, and the sha256 of the rendered artifact the
-- signer saw, so a later re-render can prove what was agreed to. Exactly one of document_id / file_id is set. The PNG is
-- never modified; readers get it as-is. Store module: src/field/signatures.js (signDocument, listSignatures).
CREATE TABLE IF NOT EXISTS field_signatures (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(20) NOT NULL,
  document_id BIGINT NULL,
  file_id BIGINT NULL,
  signer_name VARCHAR(120) NOT NULL,
  signer_email VARCHAR(190) NULL,
  signer_ip VARCHAR(45) NULL,
  user_agent VARCHAR(255) NULL,
  png MEDIUMBLOB NOT NULL,
  sha256 CHAR(64) NOT NULL,
  signed_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_sig_doc (workspace_id, kind, document_id),
  INDEX idx_field_sig_file (workspace_id, kind, file_id)
);
