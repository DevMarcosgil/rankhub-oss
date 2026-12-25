-- resumable
-- G46: make an explicit, duplicate-safe Google Docs copy of a saved content draft.
CREATE TABLE IF NOT EXISTS content_google_docs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  doc_id INT NOT NULL,
  body_sha CHAR(64) NOT NULL,
  state VARCHAR(12) NOT NULL DEFAULT 'pending',
  external_id VARCHAR(128) NULL,
  detail VARCHAR(255) NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_content_google_docs (workspace_id, doc_id, body_sha),
  INDEX idx_content_google_docs_doc (workspace_id, doc_id)
);
