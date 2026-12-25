-- 844_harness_wave6_brain.sql (Harness Wave 6 — The Brain: Knowledge Ingestion & Retrieval, 2026-12-16)
-- resumable
-- Migration number: 844. The spec's 816 was taken long ago; the live tree's highest
-- migration at build time was 843 (Harness Wave 5 Brain substrate), so W6 takes 844 —
-- stated in the wave report per repo rule 11.
-- Wave 5 planted brain_documents + brain_chunks (migration 843) with the `procedures`
-- collection first. This wave generalises the SAME store to all business knowledge
-- (§3.9): sources + connectors, the async ingest pipeline's job record, and collision
-- candidates — plus the three document columns the general store needs (which source a
-- document came from, when the source last changed it, and the owner's authoritative
-- pin). No SOP content moves: procedures stay in brain_documents where Wave 5 put them.
-- The engine here is a copy of the second-brain model built inside RankHub; nothing in
-- this migration (or this wave) connects to any external personal store.
-- Every statement is CREATE TABLE IF NOT EXISTS / additive, so a replay is a no-op.
CREATE TABLE IF NOT EXISTS brain_sources (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  type VARCHAR(40) NOT NULL,
  name VARCHAR(200) NOT NULL DEFAULT '',
  scope_json JSON NULL,
  mode VARCHAR(20) NOT NULL DEFAULT 'snapshot',
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  consent_json JSON NULL,
  credential_cipher TEXT NULL,
  on_revoke VARCHAR(10) NOT NULL DEFAULT 'retain',
  last_sync_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_brain_sources_scope (workspace_id, project_id, status, id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS brain_ingest_jobs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  source_id BIGINT NOT NULL,
  actor_json JSON NULL,
  envelope_id BIGINT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'queued',
  manifest_json JSON NULL,
  state_json JSON NULL,
  seen_count INT NOT NULL DEFAULT 0,
  ingested_count INT NOT NULL DEFAULT 0,
  skipped_count INT NOT NULL DEFAULT 0,
  failed_count INT NOT NULL DEFAULT 0,
  quarantined_count INT NOT NULL DEFAULT 0,
  total_bytes BIGINT NOT NULL DEFAULT 0,
  indexed_tokens INT NOT NULL DEFAULT 0,
  cost_usd DECIMAL(12,4) NOT NULL DEFAULT 0,
  document_ids_json JSON NULL,
  errors_json JSON NULL,
  worklog_sequence_no INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_brain_ingest_scope (workspace_id, project_id, status, id),
  INDEX idx_brain_ingest_source (workspace_id, source_id, id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS brain_collisions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  document_a_id BIGINT NOT NULL,
  document_b_id BIGINT NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'conflict',
  detail_json JSON NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'open',
  pinned_document_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_brain_collisions_scope (workspace_id, project_id, status, id)
) ENGINE=InnoDB;
ALTER TABLE brain_documents ADD COLUMN source_id BIGINT NULL;
ALTER TABLE brain_documents ADD COLUMN source_modified_at DATETIME(3) NULL;
ALTER TABLE brain_documents ADD COLUMN pinned TINYINT NOT NULL DEFAULT 0;
