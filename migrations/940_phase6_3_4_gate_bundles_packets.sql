-- 940: Phase 6.3 + 6.4 — gate bundles and native change packets (Dec 25, 2026).
-- Two additive tables for the agent-developer platform (spec id 6, §2/§3/§8):
-- 1. harness_gate_bundles — the gate's evidence object for a Lane-A custom
--    tool version: the validate output, the draft test-run fixtures recorded
--    on the version (migration 928's table — the ONLY test evidence a bundle
--    may cite), and a diff against the serving/previous version. A bundle is
--    attached to the factory work item it answers and, at queue time or by
--    an explicit attach, to the Tier 3 activation approval — so the owner's
--    decision reads the evidence with the item. After activation the agent
--    files the smoke outcome here (outcome_json), evidenced from the
--    hash-chained work log, never on the filer's word alone.
-- 2. harness_change_packets — Lane B: a native change (repo code, a tool
--    page, any built surface) filed by a key on a factory work item: spec
--    delta, patch description, verification plan, evidence, and a small
--    state machine (filed → accepted → built → verified; rejected /
--    superseded terminal). The key gains no repo or deploy reach — a
--    packet is a record; a repo-capable builder works it later under the
--    normal merge/deploy gates.
-- Both tables are workspace + project scoped like every harness record.
CREATE TABLE IF NOT EXISTS harness_gate_bundles (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  tool_id BIGINT NOT NULL,
  version_id BIGINT NOT NULL,
  work_item_kind VARCHAR(20) NULL,
  work_item_id BIGINT NULL,
  validate_json JSON NULL,
  fixtures_json JSON NULL,
  diff_json JSON NULL,
  bundle_hash CHAR(64) NULL,
  state VARCHAR(24) NOT NULL DEFAULT 'open',
  approval_id BIGINT NULL,
  outcome_json JSON NULL,
  created_by_user_id INT NULL,
  created_by_api_key_id BIGINT NULL,
  via VARCHAR(10) NULL,
  session_label VARCHAR(120) NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_gate_bundles_tool (workspace_id, tool_id, version_id),
  INDEX idx_gate_bundles_approval (workspace_id, approval_id),
  INDEX idx_gate_bundles_item (workspace_id, work_item_kind, work_item_id)
);
CREATE TABLE IF NOT EXISTS harness_change_packets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  spec_id BIGINT NULL,
  spec_delta TEXT NOT NULL,
  patch_description TEXT NOT NULL,
  verification_plan TEXT NOT NULL,
  evidence_json JSON NULL,
  state VARCHAR(20) NOT NULL DEFAULT 'filed',
  state_note VARCHAR(500) NULL,
  created_by_user_id INT NULL,
  created_by_api_key_id BIGINT NULL,
  via VARCHAR(10) NULL,
  session_label VARCHAR(120) NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_change_packets_item (workspace_id, project_id, item_id),
  INDEX idx_change_packets_state (workspace_id, state)
);
