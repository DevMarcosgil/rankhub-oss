-- resumable
-- The record snapshot stays inside the sealed evidence. The kind gates all case access.
ALTER TABLE pm_name_reviews ADD COLUMN IF NOT EXISTS source_kind VARCHAR(16) DEFAULT NULL;
ALTER TABLE pm_name_reviews ADD COLUMN IF NOT EXISTS source_id BIGINT DEFAULT NULL;
