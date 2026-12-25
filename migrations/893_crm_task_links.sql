-- Tasks overhaul (2026-12-18, Claude): extend the task linked-entity picker beyond job/contact/deal/company/photo.
--   crm_tasks.document_id  a CRM document of this project: an invoice, estimate or proposal (crm_documents.kind
--                          decides which; the picker offers all three). NULL = none.
--   crm_tasks.note_id      a note on the task's contact (crm_notes, scoped through its contact). NULL = none.
-- Number: 893, next free on the production lineage at merge time (Dec 18, 2026): 887 Concierge,
-- 888 Net Life, 890/891 W7 Stage 2/3, 892 Shelf. (First drafted as 852 on pre-#910 main a102309f,
-- then 887 on main 888315a8 — neither copy ever deployed; renumbered to 893 for the merge onto the
-- Stage 3 production tree f91200a38.)
ALTER TABLE crm_tasks ADD COLUMN document_id BIGINT NULL;
ALTER TABLE crm_tasks ADD COLUMN note_id BIGINT NULL;
CREATE INDEX idx_crm_tasks_document ON crm_tasks (workspace_id, document_id);
CREATE INDEX idx_crm_tasks_note ON crm_tasks (workspace_id, note_id);
