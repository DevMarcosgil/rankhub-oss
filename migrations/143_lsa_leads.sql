-- 143_lsa_leads.sql: Google Local Services Ads leads imported into the CRM (lsa-leads-2026-10-06).
-- resumable
-- crm_lsa_leads  one row per imported LSA lead id per project: the dedupe key. The row is inserted first, in the same
--                transaction that creates the contact, deal and note, so the same lead imported twice (Gmail sync, the
--                paste page and the backfill file, in any order) makes one contact and one deal. kind: phone | message
--                | message_reply | booking. A message_reply row points at its parent's contact and deal (it adds a note).
--                No customer data here beyond the ids: the name, phone and message live on the contact and its note.
-- Settings ride on field_workspace_kv (lsa.project.<id> on/off, lsa_ids.project.<id>, lsa_sync.project.<id>): keys that
-- end in ".project.<id>" so src/project-purge.js removes them with the project.
-- No table-level encoding clause: the table inherits the database default (test/schema.collation.test.js).
CREATE TABLE IF NOT EXISTS crm_lsa_leads (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  lead_id VARCHAR(120) NOT NULL,
  kind VARCHAR(20) NOT NULL,
  lsa_customer_id VARCHAR(20) NULL,
  contact_id BIGINT NULL,
  opportunity_id BIGINT NULL,
  received_at DATETIME(3) NULL,
  via VARCHAR(20) NOT NULL DEFAULT 'import',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_lsa_lead (project_id, lead_id),
  INDEX idx_crm_lsa_contact (workspace_id, project_id, contact_id)
);
