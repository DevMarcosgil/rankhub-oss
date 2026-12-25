-- resumable
-- Keep the checksums of the six migrations already on main. Align their tables
-- with field_jobs (as in 142 and 582). A key collision must fail the conversion:
-- never IGNORE conflicting rows. Do not rebuild tables that are already aligned.
-- MariaDB treats JSON as binary-collated text. Restore each original JSON
-- definition independently so an interrupted convert is also safe to resume.
SET @prior_wait = @@SESSION.lock_wait_timeout;
SET SESSION lock_wait_timeout = 60;
SET @target_coll = COALESCE((SELECT TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='field_jobs' AND TABLE_COLLATION LIKE 'utf8mb4%' AND TABLE_COLLATION <> 'utf8mb4_bin'), @@collation_database);

-- seo_issue_state (588_seo_connected_layer.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_issue_state' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_issue_state` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_work_items (588_seo_connected_layer.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_work_items' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_work_items` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_work_items' AND COLUMN_NAME='baseline_json' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_work_items` MODIFY `baseline_json` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_work_items' AND COLUMN_NAME='outcome_json' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_work_items` MODIFY `outcome_json` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_keyword_metric_history (588_seo_connected_layer.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_keyword_metric_history' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_keyword_metric_history` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_page_plan (588_seo_connected_layer.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_page_plan' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_page_plan` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_page_plan' AND COLUMN_NAME='keywords' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_page_plan` MODIFY `keywords` JSON NOT NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_page_plan' AND COLUMN_NAME='created_items' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_page_plan` MODIFY `created_items` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_gap_page_match (588_seo_connected_layer.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_gap_page_match' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_gap_page_match` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_disavow_versions (588_seo_connected_layer.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_disavow_versions' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_disavow_versions` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_disavow_versions' AND COLUMN_NAME='domains' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_disavow_versions` MODIFY `domains` JSON NOT NULL COMMENT ''Array of {domain, reason, toxicity_score}''', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_disavow_versions' AND COLUMN_NAME='diff_vs_prev' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_disavow_versions` MODIFY `diff_vs_prev` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_timeline_events (588_seo_connected_layer.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_timeline_events' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_timeline_events` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_timeline_events' AND COLUMN_NAME='metadata' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_timeline_events` MODIFY `metadata` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_insight_notes (588_seo_connected_layer.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_insight_notes' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_insight_notes` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_insight_notes' AND COLUMN_NAME='facts' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_insight_notes` MODIFY `facts` JSON NOT NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_indexnow_ledger (589_seo_ahrefs_openseo_extras.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_indexnow_ledger' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_indexnow_ledger` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_url_inspections (589_seo_ahrefs_openseo_extras.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_url_inspections' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_url_inspections` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_url_inspections' AND COLUMN_NAME='raw_payload' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_url_inspections` MODIFY `raw_payload` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_project_context (589_seo_ahrefs_openseo_extras.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_project_context' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_project_context` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_project_context' AND COLUMN_NAME='context_json' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_project_context` MODIFY `context_json` JSON NOT NULL COMMENT ''{scope, goals, positioning, competitors, key_pages, brand_rules, preferences}''', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_ga4_health_checks (589_seo_ahrefs_openseo_extras.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_ga4_health_checks' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_ga4_health_checks` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_ga4_health_checks' AND COLUMN_NAME='findings' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_ga4_health_checks` MODIFY `findings` JSON NOT NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_ai_sov_snapshots (589_seo_ahrefs_openseo_extras.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_ai_sov_snapshots' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_ai_sov_snapshots` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_ai_sov_snapshots' AND COLUMN_NAME='leaderboard' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_ai_sov_snapshots` MODIFY `leaderboard` JSON NOT NULL COMMENT ''[{brand, domain, mentions, share_pct, cited_pages}]''', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- bid_packages (592_planhub_sub_bidding.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='bid_packages' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `bid_packages` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- bid_invitations (592_planhub_sub_bidding.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='bid_invitations' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `bid_invitations` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- bid_plan_documents (592_planhub_sub_bidding.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='bid_plan_documents' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `bid_plan_documents` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- bid_sub_quotes (592_planhub_sub_bidding.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='bid_sub_quotes' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `bid_sub_quotes` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='bid_sub_quotes' AND COLUMN_NAME='line_items' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `bid_sub_quotes` MODIFY `line_items` JSON NOT NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='bid_sub_quotes' AND COLUMN_NAME='exclusions' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `bid_sub_quotes` MODIFY `exclusions` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='bid_sub_quotes' AND COLUMN_NAME='leveling_adjustments' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `bid_sub_quotes` MODIFY `leveling_adjustments` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- crm_deal_smart_tag_rules (594_crm_deal_smart_tag_rules.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='crm_deal_smart_tag_rules' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `crm_deal_smart_tag_rules` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_fix_plans (715_seo_fix_engine.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_fix_plans' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_fix_plans` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_fix_plans' AND COLUMN_NAME='target_cities_json' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_fix_plans` MODIFY `target_cities_json` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_fix_plans' AND COLUMN_NAME='summary_json' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_fix_plans` MODIFY `summary_json` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_fix_plan_actions (715_seo_fix_engine.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_fix_plan_actions' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_fix_plan_actions` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_fix_plan_actions' AND COLUMN_NAME='before_snapshot_json' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_fix_plan_actions` MODIFY `before_snapshot_json` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_fix_plan_actions' AND COLUMN_NAME='after_payload_json' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_fix_plan_actions` MODIFY `after_payload_json` JSON NOT NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_fix_plan_actions' AND COLUMN_NAME='verification_rule' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_fix_plan_actions` MODIFY `verification_rule` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_fix_plan_actions' AND COLUMN_NAME='verification_result' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_fix_plan_actions` MODIFY `verification_result` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- seo_fix_executions (715_seo_fix_engine.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_fix_executions' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `seo_fix_executions` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_fix_executions' AND COLUMN_NAME='diff_summary_json' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'),
  'ALTER TABLE `seo_fix_executions` MODIFY `diff_summary_json` JSON NULL', 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;

-- field_estimate_sketches (720_sketch_pro_v23.sql)
SET @align_sql = IF(EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='field_estimate_sketches' AND BINARY TABLE_COLLATION <> BINARY @target_coll),
  CONCAT('ALTER TABLE `field_estimate_sketches` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @target_coll), 'SELECT 1');
PREPARE align_stmt FROM @align_sql;
EXECUTE align_stmt;
DEALLOCATE PREPARE align_stmt;
SET SESSION lock_wait_timeout = @prior_wait;
