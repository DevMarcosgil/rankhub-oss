-- GTM Executors Phase 4 (Dec 24, 2026): the Non-Blocking Stage
-- Engine — explicit per-item dependency edges and the append-only
-- stage-event record (parked / resumed / completed / gate-held).
-- Item stages themselves are DERIVED on read (src/gtm/stage-store.js
-- + src/gtm/stage-engine.js) from gtm_items, gtm_runner_runs and
-- harness_approvals, so no stage column exists to disagree with the
-- approvals queue. Design: docs/gtm-executors-phase4-design.md.
-- Additive + idempotent.
CREATE TABLE IF NOT EXISTS gtm_item_deps (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id INT UNSIGNED NOT NULL,
  item_id INT UNSIGNED NOT NULL,
  depends_on_item_id INT UNSIGNED NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY gtm_dep_once (workspace_id, project_id, item_id, depends_on_item_id),
  KEY gtm_dep_campaign (workspace_id, project_id, campaign_id),
  KEY gtm_dep_item (workspace_id, project_id, item_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS gtm_stage_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id INT UNSIGNED NOT NULL,
  item_id INT UNSIGNED NOT NULL,
  event VARCHAR(20) NOT NULL,
  detail JSON NULL,
  actor_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY gtm_stage_item (workspace_id, project_id, item_id, id),
  KEY gtm_stage_campaign (workspace_id, project_id, campaign_id, id)
) ENGINE=InnoDB;
