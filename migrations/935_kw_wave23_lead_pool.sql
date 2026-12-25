-- KW Wave 2 F5 (Dec 24, 2026): lead pool, claim, pause & routing settings.
-- crm_lead_pool holds one row per pooled contact (a lead nobody owns yet);
-- claiming is an atomic UPDATE guarded on claimed_by IS NULL, so two
-- simultaneous claims produce exactly one owner. crm_lead_routing_settings
-- is one row per project: mode pool | round_robin | direct (default direct —
-- the feature ships dark; existing projects route exactly as before until
-- someone turns the pool on), plus the per-user pause map and the list of
-- intake sources enrolled into the pool. Additive + idempotent.
CREATE TABLE IF NOT EXISTS crm_lead_pool (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  source VARCHAR(60) NOT NULL DEFAULT '',
  pooled_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  claimed_by INT NULL,
  claimed_at DATETIME(3) NULL,
  UNIQUE KEY uq_crm_lead_pool_contact (project_id, contact_id),
  INDEX idx_crm_lead_pool_open (workspace_id, project_id, claimed_by, pooled_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS crm_lead_routing_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  mode VARCHAR(16) NOT NULL DEFAULT 'direct',
  paused_json JSON NULL,
  sources_json JSON NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_lead_routing_project (project_id)
) ENGINE=InnoDB;
