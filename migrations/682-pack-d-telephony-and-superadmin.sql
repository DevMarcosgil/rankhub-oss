CREATE TABLE IF NOT EXISTS va_telephony_provisioning (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  step_number_attached TINYINT(1) NOT NULL DEFAULT 0,
  step_a2p_10dlc TINYINT(1) NOT NULL DEFAULT 0,
  step_webhooks_registered TINYINT(1) NOT NULL DEFAULT 0,
  step_live_test_passed TINYINT(1) NOT NULL DEFAULT 0,
  phone_number_masked VARCHAR(32) NULL,
  connection_state VARCHAR(32) NOT NULL DEFAULT 'not_connected',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_telephony_ws_proj (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_superadmin_audit_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  admin_actor VARCHAR(120) NOT NULL,
  target_workspace_id BIGINT UNSIGNED NOT NULL,
  action_type VARCHAR(64) NOT NULL,
  reason_text VARCHAR(255) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_sa_audit_ws (target_workspace_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_superadmin_support_notes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  target_workspace_id BIGINT UNSIGNED NOT NULL,
  admin_actor VARCHAR(120) NOT NULL,
  note_body TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_sa_notes_ws (target_workspace_id)
) ENGINE=InnoDB;
