-- resumable
-- Roofr RX-w2-37 (2026-11-27). Additive. field_documents.status: 'ready' (default, every file made before this and every file that needs no
-- checking), 'processing' (a PDF waiting for the page-count check, src/field/documents.js processDocument) or 'failed' (the check could not read
-- it; the file is still stored and can be downloaded). status_error holds the reason; page_count is filled by the check for PDFs.
ALTER TABLE field_documents ADD COLUMN status VARCHAR(12) NOT NULL DEFAULT 'ready';
ALTER TABLE field_documents ADD COLUMN status_error VARCHAR(255) NULL;
ALTER TABLE field_documents ADD COLUMN page_count INT NULL;
