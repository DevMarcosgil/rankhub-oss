-- resumable
-- 237_social_posts_claimed_at.sql (live-check fixes, local-social-reports, 2026-10-12). MySQL 8 and MariaDB 11.8.
-- social_posts.claimed_at: when a post was claimed for submit (status -> 'submitting'). The GoHighLevel check-back
-- (src/social/gbp.js reconcileSubmitting) accepts only a GoHighLevel post created after this time; created_at is when
-- the draft was written and can be weeks earlier, so a hand-made post with the same caption could be linked by mistake.
-- One ADD COLUMN, nullable, no backfill: existing rows keep NULL and fall back to scheduled_at (or are left for a person).
-- Number 237: 234 (books planning) and 236 (realty checklist offsets) are taken on in-flight branches.
ALTER TABLE social_posts ADD COLUMN claimed_at DATETIME NULL;
