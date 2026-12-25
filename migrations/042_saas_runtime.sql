-- resumable
-- Durable worker leases and active-job uniqueness. Completed jobs release their
-- key so a user can intentionally run the same audit again.
--
-- 2026-10-02 MariaDB repair: the first version used a STORED generated column
-- (CASE WHEN state IN ('queued','running') THEN dedupe_key END). MariaDB refuses that
-- expression in GENERATED ALWAYS AS, so live boot failed here. active_dedupe_key is now
-- a plain nullable column kept by src/jobs.js: set to dedupe_key on enqueue, cleared when
-- the job reaches done/failed (and lazily before a new enqueue of the same key). The
-- UNIQUE index allows any number of NULLs, so the semantics are unchanged.
-- One clause per statement and IF NOT EXISTS tables: replaying this file is safe, the
-- runner skips a column or index that already exists (src/db.js).
ALTER TABLE jobs ADD COLUMN dedupe_key CHAR(64) NULL;
ALTER TABLE jobs ADD COLUMN active_dedupe_key CHAR(64) NULL;
ALTER TABLE jobs ADD COLUMN lease_token CHAR(36) NULL;
ALTER TABLE jobs ADD COLUMN lease_expires_at DATETIME NULL;
ALTER TABLE jobs ADD COLUMN failures INT NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX uq_jobs_active_dedupe ON jobs (active_dedupe_key);
CREATE INDEX idx_jobs_lease ON jobs (state, lease_expires_at);

CREATE TABLE IF NOT EXISTS runtime_heartbeats (
  id VARCHAR(191) PRIMARY KEY,
  kind VARCHAR(32) NOT NULL,
  started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  heartbeat_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  scheduler_at DATETIME NULL,
  stopped_at DATETIME NULL,
  INDEX idx_runtime_live (kind, heartbeat_at)
);
