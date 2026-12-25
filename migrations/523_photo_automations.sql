-- 523 (CompanyCam completion, 2026-11-29): Assistant Automations — a minimal photo-event automation
-- rules engine. A rule is per workspace+project: WHEN a photo event happens (photo_uploaded /
-- photo_tagged) IF the optional conditions match (photo stage, a tag present on the photo, the job's
-- work_type) THEN one INTERNAL action fires (apply a tag, set the photo's stage, create a job task,
-- or add a job-log note). No email/SMS/external action exists by design; sending stays off.
-- Every firing (and every action error) is logged in field_photo_automation_runs so it is visible
-- and debuggable. Additive + idempotent.
CREATE TABLE IF NOT EXISTS field_photo_automation_rules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  trigger_event VARCHAR(32) NOT NULL,
  condition_stage VARCHAR(32) NULL,
  condition_tag VARCHAR(60) NULL,
  condition_work_type VARCHAR(80) NULL,
  action_type VARCHAR(32) NOT NULL,
  action_tag VARCHAR(60) NULL,
  action_stage VARCHAR(32) NULL,
  action_title VARCHAR(255) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_photo_auto_rules_scope (workspace_id, project_id, trigger_event, enabled)
);
CREATE TABLE IF NOT EXISTS field_photo_automation_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  rule_id BIGINT NOT NULL,
  trigger_event VARCHAR(32) NOT NULL,
  photo_id BIGINT NOT NULL,
  job_id BIGINT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'fired',
  detail VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_photo_auto_runs_scope (workspace_id, project_id, created_at),
  INDEX idx_photo_auto_runs_rule (rule_id, created_at)
);
