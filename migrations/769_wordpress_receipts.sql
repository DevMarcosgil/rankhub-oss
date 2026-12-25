-- resumable
-- Bind unconfirmed action sends to the original site and copy without
-- retaining raw draft text or credentials. Older claims stay blocked.
ALTER TABLE external_actions ADD COLUMN site VARCHAR(255) NULL;
ALTER TABLE external_actions ADD COLUMN body_sha CHAR(64) NULL;
