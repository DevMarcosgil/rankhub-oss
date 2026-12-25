-- Routines scan findings (routines board, 2026-12-15): scheduled scan routines
-- (R-101 Board Cleanup Sweep, R-17 Estimate Aging Chase, R-33 Board-vs-Bank
-- Truth Check) write one row per problem found. The routine finds and queues;
-- the owner acts. A finding is never a mutation of the underlying record.
-- status: open -> acked (owner saw it) / done (owner fixed it) / resolved
-- (a later scan no longer sees the problem). Additive + idempotent.
CREATE TABLE IF NOT EXISTS va_routine_findings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  routine_key VARCHAR(64) NOT NULL,
  finding_key VARCHAR(191) NOT NULL,
  check_key VARCHAR(64) NOT NULL,
  severity VARCHAR(10) NOT NULL DEFAULT 'info',
  title VARCHAR(300) NOT NULL,
  detail_json TEXT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'open',
  first_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  resolved_at DATETIME(3) NULL,
  UNIQUE KEY uq_routine_finding (workspace_id, project_id, routine_key, finding_key),
  INDEX idx_routine_findings_open (workspace_id, project_id, status, routine_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
