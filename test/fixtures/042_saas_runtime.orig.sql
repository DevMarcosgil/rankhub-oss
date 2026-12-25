-- Durable worker leases and active-job uniqueness. Completed jobs release their
-- key so a user can intentionally run the same audit again.
ALTER TABLE jobs
  ADD COLUMN dedupe_key CHAR(64) NULL,
  ADD COLUMN active_dedupe_key CHAR(64) GENERATED ALWAYS AS (CASE WHEN state IN ('queued', 'running') THEN dedupe_key ELSE NULL END) STORED,
  ADD COLUMN lease_token CHAR(36) NULL,
  ADD COLUMN lease_expires_at DATETIME NULL,
  ADD COLUMN failures INT NOT NULL DEFAULT 0,
  ADD UNIQUE INDEX uq_jobs_active_dedupe (active_dedupe_key),
  ADD INDEX idx_jobs_lease (state, lease_expires_at);

CREATE TABLE IF NOT EXISTS runtime_heartbeats (
  id VARCHAR(191) PRIMARY KEY,
  kind VARCHAR(32) NOT NULL,
  started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  heartbeat_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  scheduler_at DATETIME NULL,
  stopped_at DATETIME NULL,
  INDEX idx_runtime_live (kind, heartbeat_at)
);
