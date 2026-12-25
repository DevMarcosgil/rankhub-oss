-- Migration 721: One-Wave Production Closure (Proposal E-Sign Audit)
-- Additive and idempotent only. Reuses existing tables from migrations 680-712.

CREATE TABLE IF NOT EXISTS va_proposal_esign_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  proposal_id BIGINT UNSIGNED NOT NULL,
  event_type VARCHAR(32) NOT NULL,
  selected_tier VARCHAR(16) NULL,
  signed_total_cents INT NULL,
  actor_name VARCHAR(160) NULL,
  payload_json MEDIUMTEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_prop_esign_ws_prop (workspace_id, proposal_id)
) ENGINE=InnoDB;
