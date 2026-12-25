-- 847_harness_wave8a_custom_tools.sql (Harness Wave 8a — Custom Tools, endpoint kind, 2026-12-16)
-- Migration number: 847. The live tree's highest migration at build time was
-- 845 (Harness Wave 7 Agent Org); 846 is left free for the in-flight Harness
-- Tab lane, so W8a takes 847 — stated in the wave report per repo rule 11.
-- A custom tool is a workspace-owned definition (custom/<slug>) registered
-- into the single dispatch at activation, so the Wave 3 gateway tiers it, the
-- Wave 4 key allowlists scope it, role budgets count it and the Wave 2 work
-- log attributes it exactly like a native tool. Definitions mirror the Agent
-- Library's provenance shape (migration 830): author + source lineage +
-- version + visibility, recorded from day one so the Stage 3 market needs no
-- later migration. Versions are content-hashed: approval attaches to the hash,
-- an edit is a new version, and rollback re-activates a previously approved
-- byte-identical version. Secrets are NEVER stored on a definition: an
-- endpoint names a secret by reference, and the value lives sealed (tenant-
-- bound AES-256-GCM, src/security/vault-envelope.js) in
-- harness_custom_tool_secrets, resolved server-side at call time only.
-- Usage counts are plan-readable from day one (Appendix C: tiers cut by
-- harness depth); enforcement stays lenient until packaging sets numbers.
-- Every statement is CREATE TABLE IF NOT EXISTS / additive, so a replay is a no-op.
CREATE TABLE IF NOT EXISTS harness_custom_tools (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  slug VARCHAR(80) NOT NULL,
  title VARCHAR(180) NOT NULL DEFAULT '',
  description VARCHAR(1000) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  active_version_id BIGINT NULL,
  author_user_id INT NULL,
  author_api_key_id BIGINT NULL,
  author_workspace_id INT NOT NULL,
  source_tool_id BIGINT NULL,
  visibility VARCHAR(24) NOT NULL DEFAULT 'private',
  health_status VARCHAR(16) NOT NULL DEFAULT 'unknown',
  health_failures INT NOT NULL DEFAULT 0,
  last_error VARCHAR(300) NOT NULL DEFAULT '',
  last_called_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_hct_ws_slug (workspace_id, slug),
  KEY idx_hct_ws_status (workspace_id, status)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS harness_custom_tool_versions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  tool_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  version_num INT NOT NULL DEFAULT 1,
  kind VARCHAR(16) NOT NULL DEFAULT 'endpoint',
  endpoint_json JSON NULL,
  input_schema_json JSON NULL,
  flags_json JSON NULL,
  declared_class VARCHAR(16) NOT NULL DEFAULT 'action',
  tier TINYINT NULL,
  timeout_ms INT NULL,
  content_hash CHAR(64) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  created_by_user_id INT NULL,
  created_by_api_key_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_hctv_tool_version (tool_id, version_num),
  KEY idx_hctv_ws (workspace_id, tool_id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS harness_custom_tool_secrets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  sealed_value TEXT NOT NULL,
  created_by_user_id INT NULL,
  created_by_api_key_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_hcts_ws_name (workspace_id, name)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS harness_custom_tool_grants (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  granted_by_user_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_hctg_ws_user (workspace_id, user_id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS harness_custom_tool_usage (
  tool_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  month CHAR(7) NOT NULL,
  calls INT NOT NULL DEFAULT 0,
  errors INT NOT NULL DEFAULT 0,
  PRIMARY KEY (tool_id, month),
  KEY idx_hctu_ws_month (workspace_id, month)
) ENGINE=InnoDB;
