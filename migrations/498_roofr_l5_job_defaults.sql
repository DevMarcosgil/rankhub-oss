-- resumable
-- Roofr lane L5 (2026-11-23). Additive and replay-safe; no existing row is rewritten.
--   workspace_profile.job_card_title   what a job card on the board shows as its title: job (job name, then address) or customer
-- The default job folders use workspace_profile.default_job_folders (JSON array, migration 331), unused until now.
ALTER TABLE workspace_profile ADD COLUMN job_card_title VARCHAR(12) NOT NULL DEFAULT 'job';
