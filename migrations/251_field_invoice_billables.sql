-- Field invoice drafts can select completed time entries and job cost rows. Source keys let a removed draft line
-- release the source safely, while billed_document_id prevents a source from being billed twice.
-- resumable
ALTER TABLE crm_document_lines ADD COLUMN field_source_type VARCHAR(16) NULL;
ALTER TABLE crm_document_lines ADD COLUMN field_source_id BIGINT NULL;
ALTER TABLE crm_document_lines ADD INDEX idx_crm_doc_lines_field_source (workspace_id, project_id, field_source_type, field_source_id);
