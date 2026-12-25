-- GoHighLevel import, part 2 (2026-10-03). Contacts keep every email and phone GHL returns (the primary one stays in
-- email/phone; the rest go to extra_emails/extra_phones as JSON arrays) and GHL's own lead source. Workflows can be
-- imported from GHL as read-only shells: the public API returns only id, name, status and version, never triggers or
-- steps, so an imported workflow is a draft with no published version (it cannot enroll anyone or send anything)
-- until someone rebuilds its steps here and publishes it. Upsert by GHL id, like the other GHL rows (052).
ALTER TABLE crm_contacts ADD COLUMN extra_emails TEXT NULL, ADD COLUMN extra_phones TEXT NULL, ADD COLUMN external_lead_source VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE crm_workflows ADD COLUMN external_source VARCHAR(16) NULL, ADD COLUMN external_id VARCHAR(64) NULL, ADD COLUMN external_name VARCHAR(120) NOT NULL DEFAULT '', ADD COLUMN external_status VARCHAR(16) NOT NULL DEFAULT '', ADD COLUMN external_version INT NULL, ADD COLUMN external_updated_at DATETIME NULL, ADD COLUMN import_note VARCHAR(255) NOT NULL DEFAULT '';
CREATE UNIQUE INDEX uq_crm_workflows_ext ON crm_workflows (project_id, external_source, external_id);
