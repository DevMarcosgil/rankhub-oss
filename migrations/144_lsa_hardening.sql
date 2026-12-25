-- 144_lsa_hardening.sql: review of the Google LSA Gmail sync before it is turned on (lsa-hardening-2026-10-06).
-- resumable
-- crm_lsa_leads.parent_lead_id  the conversation a follow-up belongs to (awx-<conversation id>). A follow-up whose
--                               conversation was never imported becomes the lead; later messages of that conversation,
--                               the first one included, find it here and attach as notes instead of a second deal.
-- crm_lsa_leads.failed_reason   set when a lead could not be imported (a short code, never customer data). The row keeps
--                               its dedupe key so the next sync skips it, and /crm/lsa lists it under "Needs attention".
-- One ADD COLUMN / ADD INDEX per statement: the runner skips one already applied, so a replay is safe.
-- No charset or collation clause: the columns take the table's (test/schema.collation.test.js).
ALTER TABLE crm_lsa_leads ADD COLUMN parent_lead_id VARCHAR(120) NULL;
ALTER TABLE crm_lsa_leads ADD COLUMN failed_reason VARCHAR(120) NULL;
ALTER TABLE crm_lsa_leads ADD INDEX idx_crm_lsa_parent (project_id, parent_lead_id);
