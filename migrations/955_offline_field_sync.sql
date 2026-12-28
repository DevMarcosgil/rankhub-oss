-- G-18 Offline field mode (2026-12-28): the server-side sync ledger for offline field writes.
-- Every write replayed from a device's offline queue (POST /field/offline/replay) while the
-- OFFLINE_FIELD flag is on lands one row here: what was asked, which conflict class it belongs
-- to, which named rule decided it, and the outcome. A CONFLICT row keeps the device's payload
-- (payload_json) and the job revision it was based on vs the revision the server held, so the
-- owner can resolve it later (keep server = drop the device write; keep device = re-run it once
-- against the recorded server revision). Money-class writes are never merged: a stale or missing
-- base revision is a conflict, full stop. Additive and idempotent; MariaDB 10.11 compatible.
CREATE TABLE IF NOT EXISTS field_offline_sync_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL DEFAULT 0,
  job_id BIGINT NULL,
  user_id INT NULL,
  idem_key VARCHAR(64) NOT NULL,
  tool VARCHAR(16) NOT NULL DEFAULT '',
  action VARCHAR(40) NOT NULL DEFAULT '',
  sync_class VARCHAR(8) NOT NULL DEFAULT 'note', -- note | state | money
  rule VARCHAR(40) NOT NULL DEFAULT '', -- append_merge | base_match | money_base_match | money_base_missing | money_base_mismatch | state_base_mismatch | refused | replayed
  outcome VARCHAR(12) NOT NULL DEFAULT 'applied', -- applied | replayed | refused | conflict
  base_revision INT NULL,
  server_revision INT NULL,
  payload_json TEXT NULL,
  message VARCHAR(255) NOT NULL DEFAULT '',
  status VARCHAR(12) NOT NULL DEFAULT 'closed', -- open (conflicts only) | resolved | closed
  resolution VARCHAR(16) NULL, -- keep_server | keep_device
  resolved_by INT NULL,
  resolved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_offline_sync_idem (workspace_id, idem_key),
  INDEX idx_field_offline_sync_open (workspace_id, project_id, status, outcome),
  INDEX idx_field_offline_sync_job (workspace_id, job_id, created_at)
);
