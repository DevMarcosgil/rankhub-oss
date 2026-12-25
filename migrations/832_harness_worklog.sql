-- 832_harness_worklog.sql (Harness Wave 2 — AI Work Log + Working Memory, 2026-12-15)
-- resumable
-- Migration number: 832. The spec's 813 was taken by /pros project profiles (in the production
-- base), 814 by citations, 830 by Agent Library and 831 by Books QBO Wave 2, so W2 takes 832
-- — stated in the wave report per repo rule 11.
-- harness_work_log: the append-only AI activity record (spec §3.4). One row per API/MCP call
--   through the central dispatch while HARNESS_WORKLOG is on. Five-field audit record (actor,
--   timestamp, canonical request/response with secrets redacted, approver, resulting resource
--   state) plus: per-workspace monotonic sequence_no; prev_hash/entry_hash hash chain for
--   tamper-evidence; role_id + explicit cost columns (Paperclip amendment — first-class columns,
--   never buried in JSON); verified_json (verified / NOT_CHECKED lists — an entry without a
--   not-checked list is rejected at write time); session label; constitution_version + profile
--   pinning the brief snapshot the action ran under (Wave 1 snapshot discipline).
-- harness_memory_notes / harness_memory_revisions: AI working memory (spec §3.4). Every edit
--   first writes an immutable revision snapshot; restore creates a NEW revision from a snapshot.
-- harness_checkpoints: signed daily chain checkpoints — chain head, date and entry count signed
--   by the server harness signing key (env HARNESS_SIGNING_KEY, never committed).
-- Every statement is CREATE TABLE IF NOT EXISTS / additive, so a replay is a no-op.
CREATE TABLE IF NOT EXISTS harness_work_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  sequence_no BIGINT NOT NULL,
  tool VARCHAR(120) NOT NULL DEFAULT '',
  actor_json JSON NULL,
  request_json JSON NULL,
  response_json JSON NULL,
  approver_json JSON NULL,
  result_state_json JSON NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'read',
  summary VARCHAR(500) NOT NULL DEFAULT '',
  role_id VARCHAR(80) NULL,
  cost_usd DECIMAL(12,4) NOT NULL DEFAULT 0,
  token_count BIGINT NULL,
  call_count INT NOT NULL DEFAULT 1,
  verified_json JSON NULL,
  session_label VARCHAR(120) NULL,
  constitution_version INT NULL,
  profile_name VARCHAR(40) NULL,
  prev_hash CHAR(64) NOT NULL DEFAULT '',
  entry_hash CHAR(64) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_harness_work_log_seq (workspace_id, sequence_no),
  INDEX idx_harness_work_log_scope (workspace_id, project_id, id),
  INDEX idx_harness_work_log_role (workspace_id, role_id, created_at),
  FULLTEXT INDEX ft_harness_work_log_summary (summary)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS harness_memory_notes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  scope_kind VARCHAR(16) NOT NULL DEFAULT 'project',
  scope_id BIGINT NULL,
  title VARCHAR(190) NOT NULL DEFAULT 'Working notes',
  body_md MEDIUMTEXT NULL,
  digest VARCHAR(1000) NOT NULL DEFAULT '',
  current_revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_harness_memory_scope (workspace_id, project_id, id),
  FULLTEXT INDEX ft_harness_memory_notes (title, digest)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS harness_memory_revisions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  note_id BIGINT NOT NULL,
  revision INT NOT NULL,
  body_md MEDIUMTEXT NULL,
  digest VARCHAR(1000) NOT NULL DEFAULT '',
  source VARCHAR(24) NOT NULL DEFAULT 'edit',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_harness_memory_rev (note_id, revision),
  INDEX idx_harness_memory_rev_scope (workspace_id, note_id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS harness_checkpoints (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  checkpoint_date DATE NOT NULL,
  head_sequence_no BIGINT NOT NULL DEFAULT 0,
  head_hash CHAR(64) NOT NULL DEFAULT '',
  entry_count BIGINT NOT NULL DEFAULT 0,
  signature VARCHAR(128) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_harness_checkpoints_day (workspace_id, checkpoint_date),
  INDEX idx_harness_checkpoints_scope (workspace_id, checkpoint_date)
) ENGINE=InnoDB;
