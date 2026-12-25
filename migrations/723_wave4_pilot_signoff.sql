-- Migration 723: Wave 4 Live Pilot Sign-Off (Beattyville Facility + Solo Contractor Stress Test)
-- Bare InnoDB additive DDL only; strictly (workspace_id, project_id) scoped.

CREATE TABLE IF NOT EXISTS launch_pilot_signoffs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  pilot_kind ENUM('beattyville_facility', 'solo_contractor_daily_driver') NOT NULL,
  gate_key VARCHAR(64) NOT NULL,
  status ENUM('pending', 'passed', 'failed') NOT NULL DEFAULT 'pending',
  evidence_note VARCHAR(500) NULL,
  verified_by_user_id INT NULL,
  verified_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_lps_ws_proj_kind_gate (workspace_id, project_id, pilot_kind, gate_key),
  KEY idx_lps_ws_proj (workspace_id, project_id)
) ENGINE=InnoDB;
