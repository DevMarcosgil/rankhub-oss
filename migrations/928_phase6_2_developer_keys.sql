-- 928: Phase 6.2 — developer keys + draft test-runs (Dec 24, 2026).
-- Two additive changes, both for the agent-developer platform (spec id 6):
-- 1. harness_custom_tool_versions.created_via — the transport the version was
--    authored through ('mcp' | 'rest'), stamped server-side from the caller's
--    auth at insert time. NULL on every version authored before this phase:
--    the stamp did not exist, and a backfill would be a guess. Key project
--    confinement itself needs NO schema change — it rides the existing
--    `project:<id>` convention in the api_keys scopes JSON (src/api/keys.js).
-- 2. harness_custom_tool_test_runs — one row per draft test-run: a DRAFT
--    custom-tool version executed on fixture input inside the call's project
--    (src/harness/custom-tools-run.js executeDraftTestRun). The record is the
--    version's proof-of-behavior for the gate: who ran it (actor key/user),
--    through which transport, in which project, with what input, and what
--    came back. Test-runs never activate a version, never reserve spend and
--    never touch the usage/health tables — this table is their only trace.
ALTER TABLE harness_custom_tool_versions ADD COLUMN created_via VARCHAR(10) NULL;
CREATE TABLE IF NOT EXISTS harness_custom_tool_test_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  tool_id BIGINT NOT NULL,
  version_id BIGINT NOT NULL,
  actor_user_id INT NULL,
  actor_api_key_id BIGINT NULL,
  via VARCHAR(10) NULL,
  session_label VARCHAR(120) NULL,
  input_json JSON NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'error',
  code VARCHAR(60) NULL,
  output_json JSON NULL,
  logs TEXT NULL,
  duration_ms INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_ct_test_runs_version (workspace_id, version_id),
  KEY idx_ct_test_runs_tool (workspace_id, tool_id)
);
