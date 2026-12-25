-- resumable
-- 2026-10-02 MariaDB repair, follow-up to 042. A MySQL 8 database that ran the first 042 has
-- active_dedupe_key as a STORED generated column, which src/jobs.js can no longer write.
-- MySQL converts a stored generated column to a plain one in place and keeps its values; on
-- MariaDB (and on any database that ran the repaired 042) the column is already plain and
-- this is a no-op. The unique index uq_jobs_active_dedupe is untouched.
ALTER TABLE jobs MODIFY COLUMN active_dedupe_key CHAR(64) NULL;
