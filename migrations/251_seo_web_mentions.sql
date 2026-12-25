-- resumable
-- Lane S3 (2026-10-17): web brand mentions from the DataForSEO Content Analysis API share the existing `mentions` table
-- (the one Media Monitoring reads). New columns only; every row written before this migration keeps source 'news'.
--   source           'news' (Google News job) or 'content_analysis' (Content Discovery > Brand mentions)
--   sentiment        positive | negative | neutral, the largest connotation probability the provider returned; NULL when none
--   domain_rank      authority 0-100 (DataForSEO domain_rank / 10) at the time it was found
--   page_type        first page type the provider gave (news, blogs, message-boards, organization, ecommerce)
--   link_status      result of the polite link check: live (links to us) | mention-only | absent | blocked | error; NULL = not checked
--   link_checked_at  when that check ran
ALTER TABLE mentions ADD COLUMN source VARCHAR(24) NOT NULL DEFAULT 'news';
ALTER TABLE mentions ADD COLUMN sentiment VARCHAR(12) NULL;
ALTER TABLE mentions ADD COLUMN domain_rank INT NULL;
ALTER TABLE mentions ADD COLUMN page_type VARCHAR(24) NULL;
ALTER TABLE mentions ADD COLUMN link_status VARCHAR(16) NULL;
ALTER TABLE mentions ADD COLUMN link_checked_at DATETIME NULL;
ALTER TABLE mentions ADD INDEX idx_mentions_source (project_id, source, found_at);
