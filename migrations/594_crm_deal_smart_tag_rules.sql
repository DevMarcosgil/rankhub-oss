-- Migration 594: owner-configured Deal Smart-Tag rules (src/crm/deal-smart-tags.js, applied from
-- src/crm/deal-record.js saveDeal). A rule tags a deal's contact when the deal matches. threshold_cents
-- stays NULL until the owner configures it — a rule with a NULL threshold never fires, and no default
-- money value is invented anywhere. Filename-tracked, run once (house rule).
CREATE TABLE IF NOT EXISTS crm_deal_smart_tag_rules (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  pipeline_id BIGINT UNSIGNED NULL,
  tag_name VARCHAR(64) NOT NULL,
  match_field ENUM('amount_cents','source','stage_kind','probability') NOT NULL,
  operator ENUM('gte','lte','eq') NOT NULL DEFAULT 'gte',
  threshold_cents BIGINT NULL,
  match_value VARCHAR(120) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_deal_smart_tags_scope (workspace_id, project_id, active, pipeline_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
