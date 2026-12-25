-- resumable
-- GoHighLevel parity W6.4 (documents and contracts). Additive and replay-safe: new columns with defaults or NULL.
-- One ADD COLUMN per statement (the runner skips a column that already exists).
--   crm_contracts       + declined_at, decline_reason (the signer declined on their link; D-A1-136)
--   crm_doc_settings    + redirect_url (where the signer goes after signing from the link; D-A1-147)
ALTER TABLE crm_contracts ADD COLUMN declined_at DATETIME(3) NULL;
ALTER TABLE crm_contracts ADD COLUMN decline_reason VARCHAR(20) NOT NULL DEFAULT '';
ALTER TABLE crm_doc_settings ADD COLUMN redirect_url VARCHAR(500) NOT NULL DEFAULT '';
