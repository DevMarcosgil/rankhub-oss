-- resumable
-- Project-level File Manager attachments selected for new proposals. Existing templates start empty.
ALTER TABLE field_templates ADD COLUMN file_document_ids JSON NULL;
