-- 843_harness_wave5_brain_delegation.sql (Harness Wave 5 — SOPs + Bounded Delegation, 2026-12-16)
-- resumable
-- Migration number: 843. The spec's 815 was taken by routine_findings; the live tree's highest
-- migration at build time was 842 (harness_approvals), so W5 takes 843 — stated in the wave
-- report per repo rule 11.
-- brain_documents + brain_chunks: the Brain document substrate (spec §3.9). Wave 5 plants it
--   with the `procedures` collection (SOPs, spec §3.5); Wave 6 generalises the SAME store to
--   all business knowledge (knowledge / prices / reference collections, sources, ingest), so
--   SOP content is never migrated between systems. A document is a knowledge copy with
--   provenance, stored as retrievable chunks; SOP-specific metadata (slug, body, references,
--   load counter, last-used stamp) rides the document record, Agent Skills-shaped.
-- harness_delegated_runs + harness_delegated_items: bounded delegation (spec §3.7). A run is
--   a Flows routine run (its Flows workflow + execution ids are recorded on the row) with an
--   explicit scope (project, tool families), a Wave 3 budget envelope (harness_run_envelopes —
--   no second envelope system), an initializer-generated checklist where every item carries
--   its definition of done, a progress record, dispatcher-held waits, and — for runs crossing
--   the policy's evaluator threshold — a read-only evaluator verdict that gates completion.
-- Every statement is CREATE TABLE IF NOT EXISTS / additive, so a replay is a no-op.
CREATE TABLE IF NOT EXISTS brain_documents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  collection VARCHAR(40) NOT NULL DEFAULT 'knowledge',
  source_type VARCHAR(40) NULL,
  source_ref VARCHAR(200) NULL,
  external_id VARCHAR(200) NULL,
  slug VARCHAR(160) NULL,
  title VARCHAR(300) NOT NULL DEFAULT '',
  description TEXT NULL,
  body_md MEDIUMTEXT NULL,
  summary TEXT NULL,
  references_json JSON NULL,
  provenance_json JSON NULL,
  content_hash CHAR(64) NULL,
  version INT NOT NULL DEFAULT 1,
  status VARCHAR(16) NOT NULL DEFAULT 'current',
  load_count INT NOT NULL DEFAULT 0,
  last_used_at DATETIME(3) NULL,
  updated_by VARCHAR(120) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_brain_docs_scope (workspace_id, project_id, collection, status, id),
  INDEX idx_brain_docs_slug (workspace_id, collection, slug)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS brain_chunks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  document_id BIGINT NOT NULL,
  ordinal INT NOT NULL DEFAULT 0,
  heading VARCHAR(300) NULL,
  locator VARCHAR(120) NULL,
  text MEDIUMTEXT NOT NULL,
  token_count INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_brain_chunks_doc (workspace_id, document_id, ordinal),
  INDEX idx_brain_chunks_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS harness_delegated_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  title VARCHAR(300) NOT NULL DEFAULT '',
  request TEXT NULL,
  tool_families_json JSON NULL,
  envelope_id BIGINT NULL,
  flow_workflow_id BIGINT NULL,
  flow_execution_id BIGINT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'running',
  evaluator_required TINYINT NOT NULL DEFAULT 0,
  evaluator_status VARCHAR(20) NULL,
  evaluator_json JSON NULL,
  evaluator_session_label VARCHAR(120) NULL,
  definition_of_done TEXT NULL,
  wait_until DATETIME(3) NULL,
  wait_reason VARCHAR(300) NULL,
  wake_job_id BIGINT NULL,
  session_label VARCHAR(120) NULL,
  actor_json JSON NULL,
  nontrivial TINYINT NOT NULL DEFAULT 0,
  sop_proposal_id BIGINT NULL,
  result_json JSON NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  completed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_harness_runs_scope (workspace_id, project_id, status, id),
  INDEX idx_harness_runs_envelope (workspace_id, envelope_id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS harness_delegated_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  run_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  ordinal INT NOT NULL DEFAULT 0,
  title VARCHAR(300) NOT NULL DEFAULT '',
  definition_of_done TEXT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  note TEXT NULL,
  evidence_json JSON NULL,
  updated_by_json JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_harness_items_run (workspace_id, run_id, ordinal),
  INDEX idx_harness_items_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;

-- Delegated runs record their Flows executions with trigger_source 'harness_delegate';
-- the va_flow_executions enum (migration 725) predates delegation, so append the value
-- (appending to an ENUM is a metadata-only change in MariaDB/MySQL).
ALTER TABLE va_flow_executions MODIFY trigger_source ENUM('manual', 'test_run', 'webhook', 'schedule', 'rankhub_event', 'replay', 'approval_resume', 'harness_delegate') NOT NULL DEFAULT 'manual';
