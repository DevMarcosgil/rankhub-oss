-- resumable
-- GHL parity lane 5 (2026-10-19), Reputation: spam flag and negative-review handling on crm_reviews. Additive.
--   spam_status   '' (not flagged) | spam (flagged by the rules or by hand) | clear (an owner said it is real)
--   spam_reason   why it was flagged
--   handled_at/by/note  a negative review someone has responded to or decided on
--   task_id       the follow-up task opened for a negative review linked to a customer
ALTER TABLE crm_reviews ADD COLUMN spam_status VARCHAR(8) NOT NULL DEFAULT '';
ALTER TABLE crm_reviews ADD COLUMN spam_reason VARCHAR(160) NOT NULL DEFAULT '';
ALTER TABLE crm_reviews ADD COLUMN handled_at DATETIME NULL;
ALTER TABLE crm_reviews ADD COLUMN handled_by INT NULL;
ALTER TABLE crm_reviews ADD COLUMN handled_note VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE crm_reviews ADD COLUMN task_id BIGINT NULL;
ALTER TABLE crm_reviews ADD INDEX idx_crm_reviews_flag (workspace_id, project_id, spam_status, rating);
