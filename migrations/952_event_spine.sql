-- 949 (G-09 One agent pack, one context, 2026-12-27): the event spine.
-- Additive + idempotent only; nothing existing is renamed, retyped or dropped.
--   harness_spine_events — ONE append-only event log shared by every surface of a job's
--     life (voice intake -> job -> dispatch -> estimate -> invoice), instead of each
--     automation keeping its own isolated record. A row is one event on one stream
--     (stream_key, canonically 'job:<field_jobs.id>'); payload_json carries the event's
--     facts (secrets redacted before storage, same discipline as harness_work_log) and
--     its optional `state` patch folds into the stream's assembled context.
--     worklog_sequence_no / worklog_entry_hash anchor the event into the tamper-evident
--     harness_work_log hash chain (harness/chain-anchor verifies that chain) when the
--     Work Log is on; NULL when it is off — the spine stands on its own either way.
--     causation_id points at the spine event that caused this one, so an agent (or a
--     Flows run) can walk a chain of cause and effect inside one context.
CREATE TABLE IF NOT EXISTS harness_spine_events (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT NOT NULL,
  project_id BIGINT NULL,
  stream_key VARCHAR(120) NOT NULL,
  event_type VARCHAR(80) NOT NULL,
  actor_json TEXT NULL,
  payload_json TEXT NULL,
  correlation_id VARCHAR(80) NULL,
  causation_id BIGINT NULL,
  worklog_sequence_no BIGINT NULL,
  worklog_entry_hash VARCHAR(64) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_spine_stream (workspace_id, project_id, stream_key, id),
  KEY idx_spine_type (workspace_id, project_id, event_type, id),
  KEY idx_spine_correlation (workspace_id, correlation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
