-- Wave 635 (numbered 638 after 637): Final 20 Deferred Clay Features (Ship Dark)
-- MariaDB 10.6+ bare ENGINE=InnoDB; zero CHARSET/COLLATE; INT workspace/project keys; BIGINT satellite keys; CHAR(6) token hints; zero DROP

CREATE TABLE IF NOT EXISTS clay_realty_ops_records (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  record_kind ENUM('open_house', 'cma', 'buyer_portal', 'weekly_seller_report', 'squeeze_page', 'referral', 'launch_playbook', 'agent_license_ce_eo', 'desk_fee', 'recruiting', 'sign_lockbox_custody') NOT NULL,
  related_contact_id BIGINT NULL,
  related_job_id BIGINT NULL,
  related_property_id BIGINT NULL,
  status VARCHAR(48) NOT NULL DEFAULT 'active',
  due_date DATE NULL,
  amount_cents BIGINT NULL,
  public_token_hint CHAR(6) NULL,
  payload_json LONGTEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_cror_ws_proj_kind (workspace_id, project_id, record_kind),
  KEY idx_cror_due (due_date)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS clay_ops_signals_and_clocks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  signal_kind ENUM('remnant', 'sub_hidden_cost', 'lien_clock', 'wc_audit', 'ebitda_addback') NOT NULL,
  job_id BIGINT NULL,
  supplier_id BIGINT NULL,
  catalog_item_id BIGINT NULL,
  deadline_date DATE NULL,
  amount_cents BIGINT NULL,
  score_bps INT NULL,
  status VARCHAR(48) NOT NULL DEFAULT 'open',
  payload_json LONGTEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_cosc_ws_proj_kind (workspace_id, project_id, signal_kind),
  KEY idx_cosc_deadline (deadline_date)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS clay_growth_draft_queues (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  draft_kind ENUM('hyperlocal_seo_page', 'gbp_proof_pulse', 'review_objection_tag', 'qr_attribution') NOT NULL,
  job_id BIGINT NULL,
  photo_id BIGINT NULL,
  slug_or_code VARCHAR(180) NULL,
  token_hint CHAR(6) NULL,
  scan_count INT NOT NULL DEFAULT 0,
  status ENUM('draft', 'approved', 'archived') NOT NULL DEFAULT 'draft',
  auto_publish_enabled TINYINT(1) NOT NULL DEFAULT 0,
  payload_json LONGTEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_cgdq_ws_proj_kind (workspace_id, project_id, draft_kind),
  KEY idx_cgdq_status (status)
) ENGINE=InnoDB;
