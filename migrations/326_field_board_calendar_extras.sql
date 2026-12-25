-- resumable
-- Jobs board, job drawer and calendar extras (lane E, 2026-10-30). Additive and replay-safe: one ADD COLUMN per
-- statement, no charset or collation clause (test/schema.collation.test.js).
--   field_jobs.close_date        expected or actual close date of the job (board filter + sort, job page field)
--   field_jobs.job_name          optional name shown above the address; the title falls back to the address
--   field_jobs.creation_source   how the job came to exist: user, import, instant_estimator, measurement, website, voice, zapier, api
--   field_jobs.owner_user_id     the single job owner, separate from the people assigned to the job
--   field_board_prefs.board_state    the user's current board filters + sort (JSON text)
--   field_board_prefs.list_state     the user's list view: filters, sort, visible columns (JSON text)
--   field_board_prefs.calendar_state the user's calendar choices: event title format, colour mode, picked people (JSON text)
ALTER TABLE field_jobs ADD COLUMN close_date DATE NULL;
ALTER TABLE field_jobs ADD COLUMN job_name VARCHAR(160) NULL;
ALTER TABLE field_jobs ADD COLUMN creation_source VARCHAR(24) NOT NULL DEFAULT 'user';
ALTER TABLE field_jobs ADD COLUMN owner_user_id INT NULL;
ALTER TABLE field_board_prefs ADD COLUMN board_state TEXT NULL;
ALTER TABLE field_board_prefs ADD COLUMN list_state TEXT NULL;
ALTER TABLE field_board_prefs ADD COLUMN calendar_state TEXT NULL;
