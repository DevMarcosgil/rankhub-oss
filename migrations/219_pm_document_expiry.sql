-- 219_pm_document_expiry.sql (realty field RF6, 2026-10-12): a type and an expiry date on a document.
-- Spec: docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md, Data model row "219_pm_document_expiry",
-- Flow 5 (the document_expiring time trigger), row RF6. field_documents is migrations/094_field_documents.sql. 219 was free on
-- main and on every remote branch; the runner applies a file it has not recorded whatever its place in the order.
-- Vendor W-9, COI and license expiry are not here: Books owns them on books_vendors.
-- resumable
-- field_documents.doc_type     lease | addendum | renters_insurance | other, NULL = not typed (every document before RF6)
-- field_documents.expires_on   the last day the document is good for, NULL = no expiry
-- src/crm/time-triggers.js document_expiring reads lease and renters_insurance rows by (project_id, expires_on)
-- One ADD per statement: the runner skips a column or index already there, so a replay is a no-op. No charset clause
ALTER TABLE field_documents ADD COLUMN doc_type VARCHAR(24) NULL;
ALTER TABLE field_documents ADD COLUMN expires_on DATE NULL;
ALTER TABLE field_documents ADD INDEX idx_field_documents_expiry (project_id, expires_on);
