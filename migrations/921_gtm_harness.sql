-- GTM Harness (Dec 23, 2026): a go-to-market campaign run as Dobson's
-- five layers in order, each a hard gate on the next. A campaign is its
-- OWN record (gtm_campaigns), optionally linked to one CRM pipeline —
-- never the pipeline itself. Its tasks are its checklist items; an item
-- can be promoted to a real field_jobs row on the board (job_id). Gate
-- overrides are owner-only, require a reason, and are logged twice: the
-- current override on the layer row, and an append-only event row.
-- Behind GTM_HARNESS (default OFF). Additive + idempotent.
CREATE TABLE IF NOT EXISTS gtm_campaigns (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(200) NOT NULL,
  product_name VARCHAR(200) NULL,
  pipeline_id INT UNSIGNED NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  started_on DATE NULL,
  target_days INT NOT NULL DEFAULT 90,
  icp JSON NULL,
  offer_line VARCHAR(600) NULL,
  owner_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY gtm_campaign_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS gtm_layers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  campaign_id INT UNSIGNED NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  layer_no TINYINT NOT NULL,
  name VARCHAR(60) NOT NULL,
  gate_criteria VARCHAR(500) NOT NULL,
  override_reason VARCHAR(500) NULL,
  override_by INT NULL,
  override_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY gtm_layer_once (campaign_id, layer_no),
  KEY gtm_layer_scope (workspace_id, project_id, campaign_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS gtm_items (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  campaign_id INT UNSIGNED NOT NULL,
  layer_id INT UNSIGNED NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  label VARCHAR(500) NOT NULL,
  tag VARCHAR(40) NULL,
  sort INT NOT NULL DEFAULT 0,
  done TINYINT(1) NOT NULL DEFAULT 0,
  done_at DATETIME(3) NULL,
  done_by INT NULL,
  job_id INT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY gtm_item_layer (layer_id, sort, id),
  KEY gtm_item_scope (workspace_id, project_id, campaign_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS gtm_signals (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  campaign_id INT UNSIGNED NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(240) NOT NULL,
  heat VARCHAR(8) NOT NULL DEFAULT 'warm',
  first_move VARCHAR(240) NOT NULL,
  sort INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY gtm_signal_scope (workspace_id, project_id, campaign_id, sort)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS gtm_gate_events (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  campaign_id INT UNSIGNED NOT NULL,
  layer_id INT UNSIGNED NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  action VARCHAR(20) NOT NULL,
  reason VARCHAR(500) NOT NULL,
  actor_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY gtm_gate_layer (layer_id, id),
  KEY gtm_gate_scope (workspace_id, project_id, campaign_id)
) ENGINE=InnoDB;
