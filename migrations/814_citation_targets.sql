-- 814 (2026-12-15): Citations tool — the Directory Tracker (migration 528) grows the fields the
-- AEO dominance workflow's citation step runs on, so citation targets live in the same
-- directory_tracker table instead of a second store:
--   display_name  the target's name when it is not in the catalog (custom targets: the niche
--                 indexes and directories a project's workflow adds itself — a closed catalog
--                 cannot hold them, which is why their states lived in a markdown file).
--   target_url    the target's own page (the listing-request / signup page), distinct from
--                 listing_url, which is OUR listing on the target once it is live.
--   target_type   directory | index | review | listing (NULL on catalog rows: derived from the
--                 catalog category at read time; stored on custom rows and on any row a person
--                 re-types by hand).
--   copy_packet   the exact listing copy packet used for the target (the paste-ready text:
--                 account values, profile fields, bio, the outreach email) — so a citation's
--                 state includes what was actually sent, not just that something was.
--   submitted_at  when the target entered Submitted (stamped on the move unless a date is
--                 given explicitly; kept as history afterwards).
-- The status vocabulary also grows in code (src/seo/directories.js): 'prepared' (packet ready,
-- not yet worked at the target) and 'rejected' (the target declined the listing) join
-- not_started/filled/submitted/live/blocked — status is VARCHAR(20), no column change needed.
-- Number note: 813 is held by the unmerged project-hide-flag branch, so this takes 814; if the
-- unmerged pros-profiles branch also lands on 814, one of the two renumbers at merge time.
-- Additive only, like every migration.
-- resumable
ALTER TABLE directory_tracker ADD COLUMN display_name VARCHAR(191) NULL;
ALTER TABLE directory_tracker ADD COLUMN target_url VARCHAR(500) NULL;
ALTER TABLE directory_tracker ADD COLUMN target_type VARCHAR(20) NULL;
ALTER TABLE directory_tracker ADD COLUMN copy_packet TEXT NULL;
ALTER TABLE directory_tracker ADD COLUMN submitted_at DATETIME NULL;
